import XCTest
import SQLite3
@testable import ADE

private actor SyncProbeRecorder {
  private(set) var hosts: [String] = []

  func record(_ host: String) {
    hosts.append(host)
  }
}

/// A value set on one thread and read on another.
private final class Locked<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value
  init(_ value: Value) { self.value = value }
  func set(_ next: Value) { lock.lock(); value = next; lock.unlock() }
  func get() -> Value { lock.lock(); defer { lock.unlock() }; return value }
}

@MainActor
private final class DeferredAccountPairingHello<Value> {
  private var continuation: CheckedContinuation<Value, Never>?

  var isWaiting: Bool { continuation != nil }

  func wait() async -> Value {
    await withCheckedContinuation { continuation in
      self.continuation = continuation
    }
  }

  func resume(returning value: Value) {
    let pending = continuation
    continuation = nil
    pending?.resume(returning: value)
  }
}

/// Default `lastActivityAt`/`startedAt` for fixture sessions. Returns "now"
/// in ISO 8601 so the >7-day staleness guard in
/// `normalizedWorkChatSessionStatus` doesn't reclassify default fixtures as
/// "ended".
private func recentIso8601Fixture() -> String {
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return f.string(from: Date())
}

@MainActor
private final class IntentCommandRecorder: ADEIntentCommandBridge {
  private(set) var commands: [(kind: ADEIntentCommandKind, payload: [String: String])] = []

  func dispatch(_ kind: ADEIntentCommandKind, payload: [String: Any]) async {
    var normalized: [String: String] = [:]
    for (key, value) in payload {
      normalized[key] = String(describing: value)
    }
    commands.append((kind, normalized))
  }
}

final class ADETests: XCTestCase {
  func testExternalSessionModelsDecodeOlderHostPayloads() throws {
    let summaryJson = #"{"provider":"claude","id":"external-1"}"#
    let summary = try JSONDecoder().decode(ExternalSessionSummary.self, from: Data(summaryJson.utf8))

    XCTAssertEqual(summary.provider, "claude")
    XCTAssertEqual(summary.id, "external-1")
    XCTAssertFalse(summary.alreadyImported)
    XCTAssertFalse(summary.possiblyActive)
    XCTAssertEqual(summary.capabilities, ExternalSessionCapabilities())
    XCTAssertNil(summary.messages)

    let resultJson = #"{"kind":"cli","sessionId":"ade-session-1","ptyId":"pty-1","laneId":"lane-1"}"#
    let result = try JSONDecoder().decode(ExternalSessionImportResult.self, from: Data(resultJson.utf8))

    XCTAssertEqual(result.kind, "cli")
    XCTAssertEqual(result.sessionId, "ade-session-1")
    XCTAssertNil(result.session)
    XCTAssertNil(result.chatSummary)
  }

  func testExternalSessionDetailDecodesDesktopContract() throws {
    let json = #"{"provider":"copilot","id":"external-3","cwd":"/tmp/project","title":"Import task","model":"gpt-5","createdAt":1785142800000,"updatedAt":1785142860000,"messageCount":4,"messages":[{"role":"user","text":"Import this session","at":1785142800000}],"sourcePath":"/tmp/session.jsonl","watchable":true,"hasOlder":true,"olderCursor":"cursor-1"}"#
    let detail = try JSONDecoder().decode(ExternalSessionDetail.self, from: Data(json.utf8))

    XCTAssertEqual(detail.provider, "copilot")
    XCTAssertEqual(detail.id, "external-3")
    XCTAssertEqual(detail.cwd, "/tmp/project")
    XCTAssertEqual(detail.title, "Import task")
    XCTAssertEqual(detail.model, "gpt-5")
    XCTAssertEqual(detail.createdAt, 1_785_142_800_000)
    XCTAssertEqual(detail.updatedAt, 1_785_142_860_000)
    XCTAssertEqual(detail.messageCount, 4)
    XCTAssertEqual(detail.messages.map(\.text), ["Import this session"])
    XCTAssertEqual(detail.sourcePath, "/tmp/session.jsonl")
    XCTAssertEqual(detail.watchable, true)
    XCTAssertTrue(detail.hasOlder)
    XCTAssertEqual(detail.olderCursor, "cursor-1")
  }

  func testExternalSessionSummaryDecodesFirstPromptAndMessages() throws {
    let json = """
    {
      "provider": "codex",
      "id": "external-2",
      "messages": [
        {"role": "user", "text": "Bring the import screen to parity", "at": 1785142800000},
        {"role": "assistant", "text": "I will inspect the DTO first.", "at": null}
      ]
    }
    """

    let summary = try JSONDecoder().decode(ExternalSessionSummary.self, from: Data(json.utf8))

    XCTAssertEqual(summary.messages, [
      ExternalSessionMessage(
        role: "user",
        text: "Bring the import screen to parity",
        at: 1_785_142_800_000
      ),
      ExternalSessionMessage(
        role: "assistant",
        text: "I will inspect the DTO first.",
        at: nil
      ),
    ])
  }

  func testExternalSessionSummaryDropsMalformedMessageWithoutDroppingSummary() throws {
    let json = """
    {
      "provider": "claude",
      "id": "external-lossy",
      "title": "Still decodes",
      "messages": [
        {"role": "user", "text": "Keep me", "at": 1785142800000},
        {"role": "assistant", "text": 42, "at": 1785142860000},
        {"role": "assistant", "text": "Keep me too", "at": 1785142920000}
      ]
    }
    """

    let summary = try JSONDecoder().decode(ExternalSessionSummary.self, from: Data(json.utf8))

    XCTAssertEqual(summary.id, "external-lossy")
    XCTAssertEqual(summary.title, "Still decodes")
    XCTAssertEqual(summary.messages?.map(\.text), ["Keep me", "Keep me too"])
  }

  func testExternalSessionSummaryDecodesHomeAndSizeLeniently() throws {
    let json = """
    {
      "provider": "grok",
      "id": "external-home",
      "sizeBytes": 20480,
      "home": {
        "kind": "lane",
        "laneId": "apple",
        "laneName": "Apple Sim Preview",
        "branchRef": "refs/heads/ade/apple",
        "color": "#a78bfa",
        "laneType": "worktree",
        "atLaneRoot": true
      }
    }
    """
    let summary = try JSONDecoder().decode(ExternalSessionSummary.self, from: Data(json.utf8))
    XCTAssertEqual(summary.provider, "grok")
    XCTAssertEqual(summary.sizeBytes, 20480)
    XCTAssertEqual(summary.home?.kind, "lane")
    XCTAssertEqual(summary.home?.laneId, "apple")
    XCTAssertEqual(summary.home?.atLaneRoot, true)

    // A malformed `home` or `sizeBytes` drops the field, never the row.
    let malformed = #"{"provider":"copilot","id":"external-bad","home":"nope","sizeBytes":"big"}"#
    let lenient = try JSONDecoder().decode(ExternalSessionSummary.self, from: Data(malformed.utf8))
    XCTAssertEqual(lenient.id, "external-bad")
    XCTAssertNil(lenient.home)
    XCTAssertNil(lenient.sizeBytes)

    let list = try JSONDecoder().decode(
      ExternalSessionListResult.self,
      from: Data(#"{"sessions":[{"provider":"kimi","id":"k1"},{"provider":"qwen","id":"q1","home":{"kind":"outside"}}]}"#.utf8)
    )
    XCTAssertEqual(list.sessions.map(\.id), ["k1", "q1"])
    XCTAssertEqual(list.sessions.last?.home?.kind, "outside")
    XCTAssertEqual(list.sessions.last?.home?.atLaneRoot, false)
  }

  // MARK: - Import policy (mirrors apps/desktop/src/shared/externalSessionPolicy.test.ts)

  func testSyncPreprocessRejectsCompressedPayloadAboveLimit() throws {
    let encodedPayload = "H4sIAAAAAAAAE6tWKkhMScnMS1eyUkqkECjVAgB1YfDxTgAAAA=="
    let envelope = """
    {"version":1,"type":"hello","requestId":"oversized","compression":"gzip","payloadEncoding":"base64","payload":"\(encodedPayload)"}
    """

    XCTAssertThrowsError(try syncPreprocessIncoming(envelope, maxUncompressedBytes: 16)) { error in
      XCTAssertTrue(error.localizedDescription.contains("Decoded sync envelope exceeds 16 bytes."))
    }
  }

  func testSyncPreprocessReportsTypedVersionSkew() {
    for (version, target) in [(0, "host"), (2, "client")] {
      let envelope = """
      {"version":\(version),"type":"hello_ok","compression":"none","payloadEncoding":"json","payload":{}}
      """
      XCTAssertThrowsError(try syncPreprocessIncoming(envelope)) { error in
        XCTAssertEqual(
          error as? SyncProtocolVersionMismatchError,
          SyncProtocolVersionMismatchError(
            receivedVersion: version,
            currentVersion: 1,
            minSupportedVersion: 1,
            updateTarget: target
          )
        )
      }
    }
  }

  func testSyncProtocolVersionFloorAcceptsTheWholeSupportedInterval() {
    XCTAssertTrue(syncProtocolVersionIsSupported(1, minSupportedVersion: 1, currentVersion: 2))
    XCTAssertTrue(syncProtocolVersionIsSupported(2, minSupportedVersion: 1, currentVersion: 2))
    XCTAssertFalse(syncProtocolVersionIsSupported(0, minSupportedVersion: 1, currentVersion: 2))
    XCTAssertFalse(syncProtocolVersionIsSupported(3, minSupportedVersion: 1, currentVersion: 2))
  }

  func testSyncPreprocessRejectsNonIntegralAndBooleanVersions() {
    for version in ["1.5", "true"] {
      let envelope = """
      {"version":\(version),"type":"hello_ok","compression":"none","payloadEncoding":"json","payload":{}}
      """
      XCTAssertThrowsError(try syncPreprocessIncoming(envelope)) { error in
        XCTAssertNil(error as? SyncProtocolVersionMismatchError)
        XCTAssertTrue(error.localizedDescription.contains("Invalid sync protocol version"))
      }
    }
  }

  func testSyncProtocolMismatchMessageNamesTheDeviceToUpdate() {
    let versions: [String: Any] = [
      "receivedVersion": 2,
      "currentVersion": 1,
      "minSupportedVersion": 1,
    ]
    XCTAssertTrue(syncProtocolMismatchMessage(
      versions.merging(["updateTarget": "host"]) { _, right in right }
    ).contains("Update DAEX on your computer"))
    XCTAssertTrue(syncProtocolMismatchMessage(
      versions.merging(["updateTarget": "client"]) { _, right in right }
    ).contains("Update DAEX on this iPhone"))
  }

  func testSyncPreprocessDecodesNodeDeflateFixture() throws {
    // Produced by Node 22's zlib.deflateSync from the JSON payload below.
    let encodedPayload = "eJyrVipJrShRslJKLsovLlbIzC3ISc1NzStJLMnMz1MYFRxUgkq1APjvqcA="
    let envelope = """
    {"version":1,"type":"chat_event","requestId":"node-deflate","compression":"deflate","payloadEncoding":"base64","payload":"\(encodedPayload)","uncompressedBytes":431}
    """

    let decoded = try XCTUnwrap(syncPreprocessIncoming(envelope))
    let payload = try XCTUnwrap(decoded.payload as? [String: Any])
    XCTAssertEqual(
      payload["text"] as? String,
      String(repeating: "cross implementation ", count: 20)
    )
  }

  func testSyncEncoderUsesNegotiatedDeflateAndKeepsLegacyGzip() throws {
    let payload = ["text": String(repeating: "ios outbound ", count: 1_000)]
    let negotiated = try syncEncodeEnvelopeText(
      type: "chat_event",
      requestId: "ios-deflate",
      projectId: "project-1",
      payload: payload,
      compressionCodec: .deflate,
      compressionThresholdBytes: 512
    )
    let negotiatedEnvelope = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(negotiated.utf8)) as? [String: Any]
    )
    XCTAssertEqual(negotiatedEnvelope["compression"] as? String, "deflate")
    let decodedNegotiated = try XCTUnwrap(
      syncPreprocessIncoming(negotiated)?.payload as? [String: Any]
    )
    XCTAssertEqual(decodedNegotiated["text"] as? String, payload["text"])

    let legacy = try syncEncodeEnvelopeText(
      type: "chat_event",
      requestId: "ios-gzip",
      projectId: "project-1",
      payload: payload,
      compressionCodec: .gzip,
      compressionThresholdBytes: 4 * 1024
    )
    let legacyEnvelope = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(legacy.utf8)) as? [String: Any]
    )
    XCTAssertEqual(legacyEnvelope["compression"] as? String, "gzip")
  }

  @MainActor
  func testSyncHelloNegotiationPreservesLegacyAndRejectsUnsupportedSelections() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    defer { service.disconnect(clearCredentials: false) }
    let brain = [
      "deviceId": "wire-host",
      "deviceName": "Mac Studio",
    ]

    try service.applyHelloPayloadForTesting([
      "brain": brain,
      "features": [String: Any](),
    ])
    var wire = service.negotiatedWireTransportForTesting()
    XCTAssertNil(wire.compressionCodec)
    XCTAssertEqual(wire.compressionThresholdBytes, 4 * 1024)
    XCTAssertFalse(wire.chunkedEnvelopes)
    XCTAssertEqual(wire.maxFrameBytes, 720 * 1024)

    try service.applyHelloPayloadForTesting([
      "brain": brain,
      "compression": ["codec": "gzip", "thresholdBytes": 1],
      "features": [
        "chunkedEnvelopes": ["enabled": true, "maxFrameBytes": 1_024],
      ],
    ])
    wire = service.negotiatedWireTransportForTesting()
    XCTAssertNil(wire.compressionCodec, "iOS offered deflate only; a host cannot select gzip.")
    XCTAssertEqual(wire.compressionThresholdBytes, 4 * 1024)
    XCTAssertFalse(wire.chunkedEnvelopes, "An invalid frame budget must not enable outbound chunks.")

    try service.applyHelloPayloadForTesting([
      "brain": brain,
      "compression": ["codec": "deflate", "thresholdBytes": 512],
      "features": [
        "chunkedEnvelopes": ["enabled": true, "maxFrameBytes": 64 * 1024],
      ],
    ])
    wire = service.negotiatedWireTransportForTesting()
    XCTAssertEqual(wire.compressionCodec, "deflate")
    XCTAssertEqual(wire.compressionThresholdBytes, 512)
    XCTAssertTrue(wire.chunkedEnvelopes)
    XCTAssertEqual(wire.maxFrameBytes, 64 * 1024)

    try service.applyHelloPayloadForTesting([
      "brain": brain,
      "compression": ["codec": "deflate", "thresholdBytes": 0],
      "features": [
        "chunkedEnvelopes": ["enabled": true, "maxFrameBytes": Int.max],
        "rosterPeer": true,
      ],
    ])
    wire = service.negotiatedWireTransportForTesting()
    XCTAssertNil(wire.compressionCodec, "A zero threshold must not turn on deflate.")
    XCTAssertEqual(wire.compressionThresholdBytes, 4 * 1024)
    XCTAssertEqual(wire.maxFrameBytes, 720 * 1024, "The host frame budget is capped locally.")
    let legacySpelling = SyncHelloNegotiation(helloPayload: [
      "features": ["rosterPeer": true],
    ])
    XCTAssertTrue(legacySpelling.featureEnabled("rosterPeer"))
  }

  /// A lane of another machine keeps a namespaced id on the phone. The host
  /// must only ever see the plain id, a command must name one machine, and a
  /// reply's lanes must come back namespaced so the next command on them goes
  /// to the same machine. Session and other non-lane ids are never touched.
  func testRemoteLaneIdsRoundTripBetweenCommandsAndReplies() throws {
    let laneA = workRemoteLaneId(machineKey: "mac-b", laneId: "lane-a")
    let laneB = workRemoteLaneId(machineKey: "mac-b", laneId: "lane-b")
    let otherMachineLane = workRemoteLaneId(machineKey: "pc-c", laneId: "lane-c")

    let cases: [(args: [String: Any], machineKey: String?, stripped: [String: String])] = [
      (["laneId": laneA, "text": laneA], "mac-b", ["laneId": "lane-a", "text": laneA]),
      (["sourceLaneId": laneB, "name": "copy"], "mac-b", ["sourceLaneId": "lane-b"]),
      (["laneId": "lane-a"], nil, ["laneId": "lane-a"]),
      ([:], nil, [:]),
    ]
    for row in cases {
      let target = try syncRemoteLaneTarget(args: row.args)
      XCTAssertEqual(target?.machineKey, row.machineKey, "\(row.args)")
      for (key, value) in row.stripped {
        XCTAssertEqual((target?.args ?? row.args)[key] as? String, value, "\(key) of \(row.args)")
      }
    }
    let list = try XCTUnwrap(syncRemoteLaneTarget(args: ["laneIds": [laneA, laneB]]))
    XCTAssertEqual(list.args["laneIds"] as? [String], ["lane-a", "lane-b"])
    XCTAssertThrowsError(try syncRemoteLaneTarget(args: ["laneId": laneA, "sourceLaneId": otherMachineLane]))

    let reply: [String: Any] = [
      "lane": ["id": "lane-a", "laneType": "worktree", "worktreePath": "/w/a", "sourceLaneId": "lane-p"],
      "lanes": [["id": "lane-b", "laneType": "worktree", "worktreePath": "/w/b"]],
      "sessions": [["id": "session-1", "laneId": "lane-a"]],
      "items": [["laneId": laneA]],
    ]
    let tagged = try XCTUnwrap(syncTagRemoteLaneIds(in: reply, machineKey: "mac-b") as? [String: Any])
    let lane = try XCTUnwrap(tagged["lane"] as? [String: Any])
    XCTAssertEqual(lane["id"] as? String, laneA)
    XCTAssertEqual(lane["sourceLaneId"] as? String, workRemoteLaneId(machineKey: "mac-b", laneId: "lane-p"))
    XCTAssertEqual(((tagged["lanes"] as? [[String: Any]])?.first?["id"]) as? String, laneB)
    let session = try XCTUnwrap((tagged["sessions"] as? [[String: Any]])?.first)
    XCTAssertEqual(session["id"] as? String, "session-1", "A session id is not a lane id.")
    XCTAssertEqual(session["laneId"] as? String, laneA)
    XCTAssertEqual(((tagged["items"] as? [[String: Any]])?.first?["laneId"]) as? String, laneA, "Tagging twice is a no-op.")

    // The tagged reply's lane goes back to its machine as the plain id.
    let next = try XCTUnwrap(syncRemoteLaneTarget(args: ["laneId": try XCTUnwrap(lane["id"] as? String)]))
    XCTAssertEqual(next.machineKey, "mac-b")
    XCTAssertEqual(next.args["laneId"] as? String, "lane-a")
  }

  @MainActor
  func testFleetProjectIdentityMergesOnlyTheSameRepositoryAcrossHubAndWork() {
    let focused = MobileProjectSummary(
      id: "focused-project",
      displayName: "Repo",
      rootPath: "/focused/Repo",
      repoOwner: "Owner",
      repoName: "Repo",
      laneCount: 0,
      isAvailable: true,
      isCached: false
    )
    let sameRepository = RemoteRosterProject(
      projectId: "remote-same-repo",
      rootPath: "/remote/Repo",
      displayName: "Repo",
      iconDataUrl: nil,
      lastOpenedAt: "2026-10-20T12:00:00.000Z",
      booted: false,
      runningCount: 0,
      attentionCount: 0,
      lanes: [],
      chats: [],
      repoOriginUrl: "git@github.com:owner/repo.git"
    )
    let sandboxClone = RemoteRosterProject(
      projectId: "remote-sandbox-clone",
      rootPath: "/remote/ade-cloud-sandbox/Repo",
      displayName: "Repo",
      iconDataUrl: nil,
      lastOpenedAt: "2026-09-01T12:00:00.000Z",
      booted: false,
      runningCount: 0,
      attentionCount: 0,
      lanes: [],
      chats: [],
      repoOriginUrl: "https://github.com/owner/repo.git"
    )
    let differentRepository = RemoteRosterProject(
      projectId: "remote-other-repo",
      rootPath: "/other/Repo",
      displayName: "Repo",
      iconDataUrl: nil,
      lastOpenedAt: nil,
      booted: false,
      runningCount: 0,
      attentionCount: 0,
      lanes: [],
      chats: [],
      repoOriginUrl: "https://github.com/owner/other.git"
    )
    let machine = MachineFleet.Machine(
      machineKey: "machine-remote",
      name: "Remote",
      state: .live,
      projects: [sameRepository, sandboxClone, differentRepository],
      rosterRevision: 1,
      lastUpdateAt: nil,
      isPinned: false
    )

    XCTAssertTrue(fleetProjectsMatch(
      identity: "owner/repo",
      folder: "repo",
      otherIdentity: "owner/repo",
      otherFolder: "repo"
    ))
    XCTAssertFalse(fleetProjectsMatch(
      identity: "owner/repo",
      folder: "repo",
      otherIdentity: "owner/other",
      otherFolder: "repo"
    ))
    XCTAssertTrue(fleetProjectsMatch(
      identity: "owner/repo",
      folder: "repo",
      otherIdentity: nil,
      otherFolder: "repo"
    ))
    XCTAssertFalse(fleetProjectsMatch(
      identity: "owner/repo",
      folder: nil,
      otherIdentity: nil,
      otherFolder: "repo"
    ))

    let workRepos = workRemoteMachineRepos(
      machines: [machine],
      identity: workRepoIdentity(owner: "Owner", name: "Repo"),
      folderKey: "repo"
    )
    // One checkout per machine: the sandbox clone is the same repository but
    // not the checkout the machine is working in, and merging it would put its
    // chats in this Work list under the same machine name.
    XCTAssertEqual(workRepos.map(\.projectId), ["remote-same-repo"])

    let hub = hubMergeFleetRosters(focused: [(project: focused, roster: nil)], machines: [machine])
    XCTAssertEqual(hub.mergedRosters[focused.id]?.projectId, focused.id)
    XCTAssertEqual(hub.extraProjects.map(\.roster.projectId), ["fleet|machine-remote|remote-other-repo"])
  }

  func testMachineConnectionBackoffStopsAfterSlowRetry() {
    let retryDelays = (1...6).map {
      machineConnectionBackoffNanoseconds(failures: $0, jitter: 1)
    }
    XCTAssertEqual(retryDelays, [
      5_000_000_000,
      15_000_000_000,
      60_000_000_000,
      120_000_000_000,
      120_000_000_000,
      120_000_000_000,
    ])
    XCTAssertNil(machineConnectionBackoffNanoseconds(failures: 7, jitter: 1))
    XCTAssertNil(machineConnectionBackoffNanoseconds(failures: 9, jitter: 1))
    XCTAssertEqual(machineConnectionBackoffNanoseconds(failures: 0, jitter: 1), 5_000_000_000)
  }

  @MainActor
  func testCtoCommandTargetFailsClosedForOfflineHomeAndIgnoresAnotherProjectHome() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    defer { service.disconnect(clearCredentials: false) }
    service.ctoHomeMachineKey = "fleet|remote-machine"
    service.ctoHomeMachineName = "Build Mac"

    XCTAssertThrowsError(try service.ctoCommandTarget()) { error in
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 14)
      XCTAssertTrue(nsError.localizedDescription.contains("Build Mac"))
    }

    service.ctoHomeProjectId = "another-project"
    let target = try service.ctoCommandTarget()
    XCTAssertNil(target.projectId)
    XCTAssertNil(target.rootPath)
    XCTAssertNil(target.repo)
  }

  func testSyncPreprocessRejectsMalformedOrUnsupportedCompressionMetadata() {
    let invalidEnvelopes = [
      """
      {"version":1,"type":"chat_event","compression":"brotli","payloadEncoding":"base64","payload":"e30="}
      """,
      """
      {"version":1,"type":"chat_event","compression":"deflate","payloadEncoding":"json","payload":{}}
      """,
      """
      {"version":1,"type":"chat_event","compression":"none","payloadEncoding":"base64","payload":"e30="}
      """,
    ]

    for envelope in invalidEnvelopes {
      XCTAssertThrowsError(try syncPreprocessIncoming(envelope))
    }
  }

  func testTerminalTextReplayClampsHostileCsiParamsWithoutOom() {
    // Hostile CSI params (cursor-forward / cursor-down / insert-line / huge
    // scroll-region) must not drive billions of cell/line appends → OOM. The
    // replay must complete quickly and stay bounded.
    let hostile =
      "\u{001B}[2000000000Cx" +      // cursor-forward 2e9 cols
      "\u{001B}[2000000000By" +      // cursor-down 2e9 rows
      "\u{001B}[2000000000Lz" +      // insert 2e9 blank lines
      "\u{001B}[1;2000000000r" +     // scroll-region bottom 2e9
      "\u{001B}[2000000000;1Hq"      // cursor-position row 2e9
    let start = Date()
    let output = sanitizeTerminalOutputForDisplay(hostile)
    let elapsed = Date().timeIntervalSince(start)

    XCTAssertLessThan(elapsed, 2.0, "hostile CSI replay should complete quickly")
    // Bounded: a few thousand short lines, not billions of cells.
    XCTAssertLessThan(output.count, 4_000 * 1_001)
    XCTAssertLessThanOrEqual(output.split(separator: "\n", omittingEmptySubsequences: false).count, 4_001)
    // Printable payload survives clamping. Use the LAST glyph written ("q"):
    // earlier glyphs ("x" on row 0) are legitimately dropped by the bounded
    // window — the cursor-down moves past maxLines, so the front rows are trimmed.
    XCTAssertTrue(output.contains("q"))
  }

  func testTerminalTextReplayBoundsManyInsertLineCommandsInOneWrite() {
    // Each insert-line command is clamped to maxLines, but many of them in ONE
    // write must not accumulate ~maxLines × N rows before the post-write trim.
    // Pre-fix this is an O(N^2) blowup (insert into a growing multi-million-row
    // array) that hangs/OOMs; the per-command trim keeps it linear and bounded.
    let payload = String(repeating: "\u{001B}[4000L", count: 2_000) + "tail\n"
    let start = Date()
    let output = sanitizeTerminalOutputForDisplay(payload)
    let elapsed = Date().timeIntervalSince(start)

    XCTAssertLessThan(elapsed, 2.0, "many insert-line commands in one write should stay bounded")
    XCTAssertLessThanOrEqual(output.split(separator: "\n", omittingEmptySubsequences: false).count, 4_001)
    XCTAssertTrue(output.contains("tail"))
  }

  @MainActor
  func testDeepLinkRouterRequestsWorkSessionNavigation() throws {
    let previousShared = SyncService.shared
    defer { SyncService.shared = previousShared }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    // Bind explicitly so the deep-link router routes through our test instance instead
    // of relying on initializer side effects to update SyncService.shared.
    SyncService.shared = service
    service.requestedWorkSessionNavigation = nil

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string: "ade://session/session-123")))

    XCTAssertEqual(service.requestedWorkSessionNavigation?.sessionId, "session-123")

    // The same link to a scout's own chat opens the scout, never Work.
    BotsPreviewData.loadStore()
    defer {
      BotsStore.shared.loadFixtureRows([])
      BotsStore.shared.requestOpen(botId: nil)
      BotsStore.shared.openRequest = nil
      UserDefaults.standard.removeObject(forKey: SyncService.knownIdentitySessionIdsDefaultsKey)
    }
    let scout = BotsPreviewData.bot(BotsPreviewData.ctoId)
    let scoutChatId = try XCTUnwrap(scout.status?.sessionId)
    XCTAssertTrue(service.knownIdentitySessionIds.contains(scoutChatId))
    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string: "ade://session/\(scoutChatId)")))

    XCTAssertNil(service.requestedWorkSessionNavigation)
    XCTAssertEqual(BotsStore.shared.pendingScoutId, scout.id)
  }

  @MainActor
  func testDeepLinkRouterPreservesScopedSessionEnvelope() throws {
    let previousShared = SyncService.shared
    defer { SyncService.shared = previousShared }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    SyncService.shared = service

    let laneId = "e906d7a2-3c16-47c5-a887-9a5989131e52"
    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "ade://session/foreign-chat?lane=\(laneId)&repo=arul28%2FVersic&branch=ver%2Fsearch-hygiene&event=12&offset=34"
    )))

    let request = try XCTUnwrap(service.requestedWorkSessionNavigation)
    XCTAssertEqual(request.sessionId, "foreign-chat")
    XCTAssertEqual(request.laneId, laneId)
    XCTAssertEqual(request.repoOwner, "arul28")
    XCTAssertEqual(request.repoName, "Versic")
    XCTAssertEqual(request.branch, "ver/search-hygiene")
    XCTAssertEqual(request.event, 12)
    XCTAssertEqual(request.offset, 34)
    XCTAssertTrue(request.hasProjectScope)
  }

  @MainActor
  func testDeepLinkRouterPreservesAccountAttentionSessionIdentityAndAnchors() throws {
    let previousShared = SyncService.shared
    defer { SyncService.shared = previousShared }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    SyncService.shared = service

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "ade://session/session-account?item=pending-approval&event=event-abc&accountMachineKey=machine-relay-key"
    )))

    let request = try XCTUnwrap(service.requestedWorkSessionNavigation)
    XCTAssertEqual(request.sessionId, "session-account")
    XCTAssertEqual(request.itemId, "pending-approval")
    XCTAssertEqual(request.eventId, "event-abc")
    XCTAssertNil(request.event)
    XCTAssertEqual(request.accountMachineKey, "machine-relay-key")
    XCTAssertTrue(request.hasCanonicalScope)
  }

  func testAccountAttentionMachineRoutingUsesCanonicalKeyAndConnectionIdentity() throws {
    let machines = try JSONDecoder().decode(
      [AccountMachine].self,
      from: Data(
        #"""
        [{
          "machineKey": "machine-relay-key",
          "deviceId": "device-studio",
          "name": "Studio Mac",
          "reachableEndpoints": [],
          "online": true
        }, {
          "machineKey": "machine-laptop-key",
          "deviceId": "device-laptop",
          "name": "Laptop",
          "reachableEndpoints": [],
          "online": true
        }]
        """#.utf8
      )
    )

    let target = try XCTUnwrap(
      syncAccountMachineNavigationTarget(
        rawMachineKey: "machine-relay-key",
        machines: machines
      )
    )
    XCTAssertEqual(target.deviceId, "device-studio")
    XCTAssertNil(
      syncAccountMachineNavigationTarget(
        rawMachineKey: "Studio Mac",
        machines: machines
      ),
      "Display names must never substitute for the canonical account machine key"
    )
    XCTAssertTrue(
      syncAccountMachineNavigationIsCurrent(
        targetDeviceId: target.deviceId,
        activeHostIdentity: "device-studio",
        connectionState: .connected
      )
    )
    XCTAssertFalse(
      syncAccountMachineNavigationIsCurrent(
        targetDeviceId: target.deviceId,
        activeHostIdentity: "device-laptop",
        connectionState: .connected
      )
    )
    XCTAssertFalse(
      syncAccountMachineNavigationIsCurrent(
        targetDeviceId: target.deviceId,
        activeHostIdentity: "device-studio",
        connectionState: .disconnected
      )
    )
  }

  @MainActor
  func testDeepLinkRouterPreservesHttpsSessionProjectScope() throws {
    let previousShared = SyncService.shared
    defer { SyncService.shared = previousShared }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    SyncService.shared = service

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "https://ade-app.dev/open?type=session&id=foreign-chat&repo=arul28%2FVersic&branch=ver%2Fsearch-hygiene"
    )))

    XCTAssertEqual(service.requestedWorkSessionNavigation?.sessionId, "foreign-chat")
    XCTAssertEqual(service.requestedWorkSessionNavigation?.repoOwner, "arul28")
    XCTAssertEqual(service.requestedWorkSessionNavigation?.repoName, "Versic")
    XCTAssertEqual(service.requestedWorkSessionNavigation?.branch, "ver/search-hygiene")
  }

  @MainActor
  func testDeepLinkRouterRejectsMalformedCrossMachineScope() throws {
    let previousShared = SyncService.shared
    defer { SyncService.shared = previousShared }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    SyncService.shared = service
    service.requestedWorkSessionNavigation = nil

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "https://ade-app.dev/open?type=session&id=foreign-chat&repo=arul28%2FVersic%2Fextra"
    )))

    XCTAssertNil(service.requestedWorkSessionNavigation)

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "ade://session/foreign-chat?accountMachineKey=not%20valid"
    )))
    XCTAssertNil(service.requestedWorkSessionNavigation)

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "ade://session/foreign-chat?item=%2F"
    )))
    XCTAssertNil(service.requestedWorkSessionNavigation)

    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string:
      "ade://pr/arul28/ADE/42?accountMachineKey=not%20valid"
    )))
    XCTAssertNil(service.requestedPrNavigation)
  }

  /// A chat link to a machine that isn't connected: the shared rule
  /// (desktop and web `openOnMachineOrSavedCopy`) for its saved chats.
  func testOwnedChatLinkUsesTheMachinesSavedChats() throws {
    let copy = try JSONDecoder().decode(CloudSavedChatRow.self, from: Data(#"{"machineKey":"m","chatId":"c","laneId":"l"}"#.utf8))
    func read(_ copy: CloudSavedChatRow?, deleted: Bool?, failed: Bool = false) -> CloudSavedChatLookup {
      CloudSavedChatLookup(copy: copy, computerDeleted: deleted, failed: failed)
    }
    let cases: [(String, CloudSavedChatLookup, String?, OwnedLinkMachineStage, OwnedLinkSavedChatAnswer)] = [
      ("deleted, saved: opens the copy before a pair", read(copy, deleted: true), "l", .notConnected, .openCopy),
      ("deleted, not saved: gone, no pair", read(nil, deleted: true), nil, .notConnected, .gone),
      ("deleted, saved with no lane: gone", read(copy, deleted: true), nil, .notListed, .gone),
      ("live computer, saved: pairs first", read(copy, deleted: false), "l", .notConnected, .carryOn),
      ("no row says, saved: pairs first", read(copy, deleted: nil), "l", .notConnected, .carryOn),
      ("pair failed, saved: opens the copy", read(copy, deleted: false), "l", .pairFailed, .openCopy),
      ("pair failed, not saved: today's sentence", read(nil, deleted: false), nil, .pairFailed, .carryOn),
      ("pair failed, read failed: today's sentence", read(nil, deleted: nil, failed: true), nil, .pairFailed, .carryOn),
      ("not listed, saved: opens the copy", read(copy, deleted: nil), "l", .notListed, .openCopy),
      ("not listed, read failed: couldn't check", read(nil, deleted: nil, failed: true), nil, .notListed, .couldNotCheck),
      ("not listed, nothing saved: today's sentence", read(nil, deleted: nil), nil, .notListed, .carryOn),
    ]
    for (name, lookup, laneId, stage, expected) in cases {
      XCTAssertEqual(ownedLinkSavedChatAnswer(lookup, copyLaneId: laneId, stage: stage), expected, name)
    }
  }

  func testDeepLinkRepoParserRejectsMalformedRepoValues() throws {
    let valid = try XCTUnwrap(ADEDeepLinkURLParsing.splitRepo("arul/ADE"))

    XCTAssertEqual(valid.owner, "arul")
    XCTAssertEqual(valid.repo, "ADE")
    XCTAssertNil(ADEDeepLinkURLParsing.splitRepo("arul/ADE/extra"))
    XCTAssertNil(ADEDeepLinkURLParsing.splitRepo("arul/"))
    XCTAssertNil(ADEDeepLinkURLParsing.splitRepo("/ADE"))
  }

  func testWorkShellProjectScopeDoesNotMixForeignLaneIdWithActiveRoot() {
    var lane = makeLaneSummary(id: "lane-foreign", name: "Foreign", laneType: "worktree", branchRef: "ade/foreign")
    lane.projectId = "project-foreign"

    let scope = workShellProjectScope(
      for: lane,
      projects: []
    )

    XCTAssertEqual(scope.projectId, "project-foreign")
    XCTAssertNil(scope.projectRootPath)
  }

  func testWorkShellProjectScopeKeepsKnownLaneProjectWhenCatalogIsStale() {
    var lane = makeLaneSummary(id: "lane-mobile", name: "Mobile", laneType: "worktree", branchRef: "ade/mobile")
    lane.projectId = "project-mobile"
    lane.worktreePath = "/repo/mobile/.ade/worktrees/lane-mobile"

    let scope = workShellProjectScope(
      for: lane,
      projects: [
        MobileProjectSummary(
          id: "project-parent",
          displayName: "Parent",
          rootPath: "/repo",
          laneCount: 1,
          isAvailable: true,
          isCached: true
        ),
      ]
    )

    XCTAssertEqual(scope.projectId, "project-mobile")
    XCTAssertNil(scope.projectRootPath)
  }

  func testWorkShellProjectScopeDoesNotFallbackToActiveProjectWhenLaneScopeIsMissing() {
    let lane = makeLaneSummary(id: "lane-missing", name: "Missing", laneType: "worktree", branchRef: "ade/missing")

    let scope = workShellProjectScope(
      for: lane,
      projects: [
        MobileProjectSummary(
          id: "project-active",
          displayName: "Active",
          rootPath: "/tmp/project-active",
          laneCount: 1,
          isAvailable: true,
          isCached: true
        ),
      ]
    )

    XCTAssertNil(scope.projectId)
    XCTAssertNil(scope.projectRootPath)
  }

  func testWorkShellProjectScopeDoesNotUseParentProjectForNestedLanePath() {
    var lane = makeLaneSummary(id: "lane-mobile", name: "Mobile", laneType: "worktree", branchRef: "ade/mobile")
    lane.worktreePath = "/repo/mobile/.ade/worktrees/lane-mobile"

    let scope = workShellProjectScope(
      for: lane,
      projects: [
        MobileProjectSummary(
          id: "project-parent",
          displayName: "Parent",
          rootPath: "/repo",
          laneCount: 1,
          isAvailable: true,
          isCached: true
        ),
      ]
    )

    XCTAssertNil(scope.projectId)
    XCTAssertNil(scope.projectRootPath)
  }

  @MainActor
  func testQueuedShellStartUsesLaneProjectScopeWithoutActiveFallback() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "work.startCliSession",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-active", rootPath: "/tmp/project-active")
    service.disconnect()

    do {
      _ = try await service.startShellSession(
        laneId: "lane-scoped",
        targetProjectId: "project-lane",
        targetProjectRootPath: "/tmp/project-lane"
      )
      XCTFail("Expected queued shell start to throw after persisting the operation.")
    } catch is QueuedRemoteCommandError {
      // Expected: the shell command was queued for replay.
    }

    let queued = service.pendingOperationsForTesting()
    XCTAssertEqual(queued.count, 1)
    XCTAssertEqual(queued.first?.kind, "command")
    XCTAssertEqual(queued.first?.action, "work.startCliSession")
    XCTAssertEqual(queued.first?.projectId, "project-lane")
    XCTAssertEqual(queued.first?.projectRootPath, "/tmp/project-lane")
    XCTAssertEqual(queued.first?.fallbackToActiveProjectScope, false)
  }

  @MainActor
  func testShellStartWithoutLaneProjectScopeDoesNotQueueAgainstActiveProject() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "work.startCliSession",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-active", rootPath: "/tmp/project-active")
    service.disconnect()

    do {
      _ = try await service.startShellSession(laneId: "lane-missing")
      XCTFail("Expected missing shell project scope to fail before queueing.")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("project scope"))
    }

    XCTAssertTrue(service.pendingOperationsForTesting().isEmpty)
    XCTAssertEqual(service.pendingOperationCount, 0)
  }

  /// What each access pick sends to the machine, as desktop sends it
  /// (`summarizeNativeControls` for a chat, `cliPermissionModeForProvider`
  /// for a CLI start): a host reads the provider's own field, and an older
  /// one only the generic word. And how a session the desktop made reads back.
  func testAccessPickSendsTheFieldsTheHostReads() {
    func chatFields(_ provider: String, _ mode: String) -> [String: String] {
      let w = workRuntimeWireFields(provider: provider, mode: mode)
      let fields: [String: String?] = [
        "permissionMode": w.permissionWord, "interactionMode": w.interactionMode,
        "claudePermissionMode": w.claudePermissionMode, "codexApprovalPolicy": w.codexApprovalPolicy,
        "codexSandbox": w.codexSandbox, "codexConfigSource": w.codexConfigSource,
        "opencodePermissionMode": w.opencodePermissionMode, "droidPermissionMode": w.droidPermissionMode,
        "musePermissionMode": w.musePermissionMode, "copilotPermissionMode": w.copilotPermissionMode,
        "devinPermissionMode": w.devinPermissionMode, "cursorModeId": w.cursorModeId,
      ]
      return fields.compactMapValues { $0 }
    }
    // The fields `WorkChatStartCalls.startCli` sends.
    func cliFields(_ provider: String, _ mode: String) -> [String: String] {
      let w = workRuntimeWireFields(provider: provider, mode: mode)
      let fields: [String: String?] = [
        "permissionMode": workCliPermissionMode(provider: provider, runtimeMode: mode),
        "droidPermissionMode": w.droidPermissionMode, "musePermissionMode": w.musePermissionMode,
        "devinPermissionMode": w.devinCliPermissionMode,
      ]
      return fields.compactMapValues { $0 }
    }

    let chats: [(provider: String, mode: String, expected: [String: String])] = [
      ("claude", "auto", ["permissionMode": "auto", "claudePermissionMode": "auto", "interactionMode": "default"]),
      ("codex", "edit", ["permissionMode": "edit", "codexApprovalPolicy": "untrusted", "codexSandbox": "workspace-write", "codexConfigSource": "flags"]),
      ("cursor", "edit", ["permissionMode": "edit", "cursorModeId": "ask"]),
      ("cursor", "full-auto", ["permissionMode": "full-auto", "cursorModeId": "full-auto"]),
      ("opencode", "default", ["permissionMode": "edit", "opencodePermissionMode": "edit"]),
      ("droid", "auto-high", ["permissionMode": "full-auto", "droidPermissionMode": "auto-high"]),
      ("droid", "agi", ["permissionMode": "full-auto", "droidPermissionMode": "agi"]),
      ("muse", "read-only", ["permissionMode": "plan", "interactionMode": "default", "musePermissionMode": "denyUnmatched"]),
      ("pi", "default", ["permissionMode": "default"]),
      ("pi", "plan", ["permissionMode": "plan"]),
      ("devin", "normal", ["permissionMode": "plan", "devinPermissionMode": "ask", "opencodePermissionMode": "plan"]),
      ("devin", "smart", ["permissionMode": "auto", "devinPermissionMode": "smart", "opencodePermissionMode": "edit"]),
    ]
    for c in chats {
      XCTAssertEqual(chatFields(c.provider, c.mode), c.expected, "chat \(c.provider) \(c.mode)")
    }

    let clis: [(provider: String, mode: String, expected: [String: String])] = [
      ("devin", "normal", ["devinPermissionMode": "normal", "permissionMode": "default"]),
      ("devin", "accept-edits", ["devinPermissionMode": "accept-edits", "permissionMode": "edit"]),
      ("devin", "smart", ["devinPermissionMode": "smart", "permissionMode": "auto"]),
      ("devin", "bypass", ["devinPermissionMode": "bypass", "permissionMode": "full-auto"]),
      ("devin", "ask", ["devinPermissionMode": "ask", "permissionMode": "plan"]),
      ("devin", "plan", ["devinPermissionMode": "plan", "permissionMode": "plan"]),
      ("droid", "agi", ["droidPermissionMode": "agi", "permissionMode": "default"]),
      ("droid", "auto-high", ["droidPermissionMode": "auto-high", "permissionMode": "full-auto"]),
      ("muse", "read-only", ["musePermissionMode": "denyUnmatched", "permissionMode": "plan"]),
      ("codex", "plan", ["permissionMode": "plan"]),
      ("claude", "auto", ["permissionMode": "auto"]),
      ("shell", "plan", [:]),
    ]
    for c in clis {
      XCTAssertEqual(cliFields(c.provider, c.mode), c.expected, "CLI \(c.provider) \(c.mode)")
    }

    // A session made elsewhere reads back as the pick that made it.
    let readBack: [(summary: AgentChatSessionSummary, expected: String)] = [
      (makeAgentChatSessionSummary(provider: "pi", model: "pi/work/openai-codex/gpt-5.4", status: "active", permissionMode: "plan"), "plan"),
      (makeAgentChatSessionSummary(provider: "pi", model: "pi/work/openai-codex/gpt-5.4", status: "active", permissionMode: "full-auto"), "full-auto"),
      (makeAgentChatSessionSummary(provider: "opencode", status: "active", permissionMode: "default"), "edit"),
    ]
    for c in readBack {
      XCTAssertEqual(workInitialRuntimeMode(c.summary), c.expected, "\(c.summary.provider) \(c.summary.permissionMode ?? "")")
    }
    XCTAssertEqual(workDroidRuntimeMode(droidPermissionMode: "agi", permissionMode: "full-auto"), "agi")
    XCTAssertEqual(workDroidModeFromPermissionMode("edit"), "auto-low")
  }

  func testUnwrapSyncCommandResponseReturnsResultPayload() throws {
    let raw: [String: Any] = [
      "commandId": "cmd-1",
      "ok": true,
      "result": [
        "refreshedCount": 1,
        "lanes": [["id": "lane-1"]],
      ],
    ]

    let result = try unwrapSyncCommandResponse(raw) as? [String: Any]

    XCTAssertEqual(result?["refreshedCount"] as? Int, 1)
    XCTAssertEqual((result?["lanes"] as? [[String: String]])?.first?["id"], "lane-1")
  }

  func testUnwrapSyncCommandResponseThrowsRemoteErrorMessage() {
    let raw: [String: Any] = [
      "commandId": "cmd-1",
      "ok": false,
      "error": [
        "code": "command_failed",
        "message": "Lane hydration blew up.",
      ],
    ]

    XCTAssertThrowsError(try unwrapSyncCommandResponse(raw)) { error in
      XCTAssertEqual((error as NSError).localizedDescription, "Lane hydration blew up.")
      XCTAssertEqual((error as NSError).userInfo["ADEErrorCode"] as? String, "command_failed")
    }
  }

  func testUnwrapSyncCommandResponsePreservesHostUnavailableFields() {
    let raw: [String: Any] = [
      "commandId": "cmd-1",
      "ok": false,
      "error": [
        "code": "host_unavailable",
        "message": "This machine is starting its project connection.",
        "reason": "starting",
        "recoveryEligible": false,
        "snapshot": [
          "state": "starting",
          "headline": "Starting services",
          "body": "This machine is starting its project connection.",
          "conflict": NSNull(),
          "recoveryEligible": false,
        ],
      ],
    ]
    XCTAssertThrowsError(try unwrapSyncCommandResponse(raw)) { error in
      XCTAssertTrue(isSyncHostUnavailableError(error))
      XCTAssertEqual((error as NSError).userInfo["ADEErrorReason"] as? String, "starting")
      XCTAssertEqual(syncHostReadinessSnapshot(from: error)?.state, .starting)
    }
  }

  func testCommandEnvelopePayloadIncludesProjectScope() throws {
    let payload = syncCommandEnvelopePayload(
      commandId: "cmd-1",
      action: "lanes.create",
      args: ["name": "Feature lane"],
      projectId: " project-1 ",
      projectRootPath: " /tmp/project-one/ "
    )

    XCTAssertEqual(payload["commandId"] as? String, "cmd-1")
    XCTAssertEqual(payload["action"] as? String, "lanes.create")
    XCTAssertEqual(payload["projectId"] as? String, "project-1")
    XCTAssertEqual(payload["projectRootPath"] as? String, "/tmp/project-one")
    let args = try XCTUnwrap(payload["args"] as? [String: Any])
    XCTAssertEqual(args["name"] as? String, "Feature lane")
  }

  /// A command's project to the host: a machine-wide action stays projectless
  /// unless it keeps the project it names (the phone's answer to a size
  /// request is read in the chat's project), and never borrows the active one.
  func testCommandProjectScopeKeepsOnlyTheNamedProjectForMachineWideActions() {
    struct Case { let name: String; let runtime: Bool; let keeps: Bool; let target: String?; let root: String?; let id: String?; let path: String? }
    let cases = [
      Case(name: "machine-wide drops a named project", runtime: true, keeps: false, target: "project-b", root: "/b", id: nil, path: nil),
      Case(name: "machine-wide keeps the project it names", runtime: true, keeps: true, target: "project-b", root: "/b", id: "project-b", path: "/b"),
      Case(name: "machine-wide never borrows the active project", runtime: true, keeps: true, target: " ", root: nil, id: nil, path: nil),
      Case(name: "project action falls back to the active project", runtime: false, keeps: false, target: nil, root: nil, id: "project-a", path: "/a"),
      Case(name: "another project with no root sends none", runtime: false, keeps: false, target: "project-b", root: nil, id: "project-b", path: nil),
    ]
    for c in cases {
      let scope = syncCommandProjectScope(
        actionIsRuntimeScoped: c.runtime,
        keepsProjectForRuntimeAction: c.keeps,
        fallbackToActiveProjectScope: true,
        targetProjectId: c.target,
        targetProjectRootPath: c.root,
        activeProjectId: "project-a",
        activeProjectRootPath: "/a"
      )
      XCTAssertEqual(scope.projectId, c.id, c.name)
      XCTAssertEqual(scope.rootPath, c.path, c.name)
    }
  }

  func testCommandEnvelopePayloadOmitsBlankProjectScope() {
    let payload = syncCommandEnvelopePayload(
      commandId: "cmd-1",
      action: "lanes.list",
      args: [:],
      projectId: "  ",
      projectRootPath: "  "
    )

    XCTAssertNil(payload["projectId"])
    XCTAssertNil(payload["projectRootPath"])
  }

  func testMakePrGithubSnapshotArgsIncludesExternalClosedOnlyWhenRequested() throws {
    let defaultArgs = makePrGithubSnapshotArgs(force: false, includeExternalClosed: false)
    XCTAssertEqual(defaultArgs["force"] as? Bool, false)
    XCTAssertNil(defaultArgs["includeExternalClosed"])
    XCTAssertNil(defaultArgs["revalidate"])

    let historyArgs = makePrGithubSnapshotArgs(
      force: true,
      includeExternalClosed: true,
      historyPageLimit: 4,
      revalidate: false,
      includeStateCounts: true
    )
    XCTAssertEqual(historyArgs["force"] as? Bool, true)
    XCTAssertEqual(historyArgs["includeExternalClosed"] as? Bool, true)
    XCTAssertEqual(historyArgs["historyPageLimit"] as? Int, 4)
    XCTAssertEqual(historyArgs["revalidate"] as? Bool, false)
    XCTAssertEqual(historyArgs["includeStateCounts"] as? Bool, true)
  }

  func testProjectScopedOutboundEnvelopeTypesIncludeActiveProjectId() {
    let projectScopedTypes = [
      "changeset_batch",
      "changeset_ack",
      "command",
      "file_request",
      "terminal_subscribe",
      "terminal_unsubscribe",
      "terminal_input",
      "terminal_resize",
      "chat_subscribe",
      "chat_unsubscribe",
      "chat_history",
    ]

    for type in projectScopedTypes {
      XCTAssertEqual(
        syncOutboundEnvelopeProjectId(type: type, activeProjectId: " project-1 "),
        "project-1",
        "\(type) should carry the active project id"
      )
    }
  }

  func testRuntimeScopedOutboundEnvelopeTypesRemainProjectless() {
    let runtimeScopedTypes = [
      "hello",
      "pairing_request",
      "project_catalog_request",
      "project_switch_request",
      "project_browse_request",
      "project_default_parent_dir_request",
      "project_open_request",
      "project_create_request",
      "project_clone_request",
      "project_list_my_github_repos_request",
      "heartbeat",
    ]

    for type in runtimeScopedTypes {
      XCTAssertNil(
        syncOutboundEnvelopeProjectId(type: type, activeProjectId: "project-1"),
        "\(type) should not inherit the active project id"
      )
    }
    XCTAssertNil(syncOutboundEnvelopeProjectId(type: "file_request", activeProjectId: "  "))
  }

  func testDecodeHydrationPayloadWrapsMalformedHostData() {
    XCTAssertThrowsError(
      try decodeHydrationPayload(
        ["lanes": []],
        as: DummyHydrationPayload.self,
        domainLabel: "lane",
        decoder: JSONDecoder()
      )
    ) { error in
      XCTAssertEqual((error as NSError).localizedDescription, "The machine returned incomplete lane data. Pull to retry or reconnect the machine.")
    }
  }

  func testInitialHydrationGateWaitsUntilProjectRowArrives() async throws {
    var projectId: String?
    var sleepCalls: [UInt64] = []

    try await InitialHydrationGate.waitForProjectRow(
      timeoutNanoseconds: 1_000,
      pollIntervalNanoseconds: 200,
      currentProjectId: { projectId },
      sleep: { interval in
        sleepCalls.append(interval)
        if sleepCalls.count == 2 {
          projectId = "project-1"
        }
      }
    )

    XCTAssertEqual(sleepCalls, [200, 200])
  }

  func testInitialHydrationGateCancelsWhenConnectionGenerationChanges() async {
    var activeGeneration = 1
    var sleepCalls: [UInt64] = []

    await XCTAssertThrowsErrorAsync(
      try await InitialHydrationGate.waitForProjectRow(
        timeoutNanoseconds: 1_000,
        pollIntervalNanoseconds: 200,
        currentProjectId: { nil },
        shouldContinue: { activeGeneration == 1 },
        sleep: { interval in
          sleepCalls.append(interval)
          if sleepCalls.count == 2 {
            activeGeneration = 2
          }
        }
      )
    ) { error in
      XCTAssertTrue(error is CancellationError)
    }

    XCTAssertEqual(sleepCalls, [200, 200])
  }

  func testInitialHydrationGateTimesOutWithFriendlyMessage() async {
    await XCTAssertThrowsErrorAsync(
      try await InitialHydrationGate.waitForProjectRow(
        timeoutNanoseconds: 600,
        pollIntervalNanoseconds: 200,
        currentProjectId: { nil },
        sleep: { _ in }
      )
    ) { error in
      XCTAssertEqual((error as NSError).localizedDescription, SyncHydrationMessaging.projectDataTimeout)
    }
  }

  func testSyncRequestTimeoutUsesFriendlyHealthCheckAndAmbiguousSendMessages() {
    XCTAssertEqual(SyncRequestTimeout.defaultTimeoutNanoseconds, 30_000_000_000)
    XCTAssertEqual(SyncRequestTimeout.chatSendTimeoutNanoseconds, 120_000_000_000)
    XCTAssertEqual(SyncRequestTimeout.commandTimeoutNanoseconds(for: "lanes.delete"), 240_000_000_000)
    XCTAssertEqual(SyncRequestTimeout.commandTimeoutNanoseconds(for: "lanes.rename"), 30_000_000_000)
    XCTAssertEqual(SyncRequestTimeout.error().localizedDescription, "The machine took too long to respond. Try again.")
    XCTAssertEqual(
      SyncRequestTimeout.error(message: SyncRequestTimeout.chatSendMessage).localizedDescription,
      "DAEX couldn't confirm whether this message started. Your draft was restored; check the transcript before sending again."
    )
  }

  func testSyncRequestTimeoutOnlyReconnectsAfterSocketSilence() {
    XCTAssertFalse(
      syncShouldReconnectAfterRequestTimeout(
        now: 100,
        lastInboundMessageAt: 94,
        silenceThreshold: 12
      )
    )
    XCTAssertTrue(
      syncShouldReconnectAfterRequestTimeout(
        now: 100,
        lastInboundMessageAt: 80,
        silenceThreshold: 12
      )
    )
    XCTAssertTrue(
      syncShouldReconnectAfterRequestTimeout(
        now: 100,
        lastInboundMessageAt: nil,
        silenceThreshold: 12
      )
    )
  }

  func testCommandSendFailureQueuePolicyPreservesQueueableTimeoutsOnly() {
    XCTAssertTrue(
      syncShouldQueueCommandAfterSendFailure(
        error: SyncRequestTimeout.error(),
        canSendLiveRequests: true,
        queueable: true
      )
    )
    XCTAssertTrue(
      syncShouldQueueCommandAfterSendFailure(
        error: NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut),
        canSendLiveRequests: false,
        queueable: true
      )
    )

    let error = NSError(
      domain: "ADE",
      code: 17,
      userInfo: [
        NSLocalizedDescriptionKey: "Remote command failed.",
        "ADEErrorCode": "command_failed",
      ]
    )

    XCTAssertFalse(
      syncShouldQueueCommandAfterSendFailure(
        error: error,
        canSendLiveRequests: false,
        queueable: true
      )
    )
    XCTAssertFalse(
      syncShouldQueueCommandAfterSendFailure(
        error: SyncRequestTimeout.error(),
        canSendLiveRequests: true,
        queueable: false
      )
    )
    XCTAssertFalse(
      SyncAttemptedLiveFailurePolicy.preserveForManualRetry == .enqueueSafely,
      "An ambiguous live chat send must use the manual-retry policy instead of the durable queue."
    )
  }

  func testSyncReconnectStateUsesBackoffAndResetsAfterSuccess() {
    var state = SyncReconnectState()

    XCTAssertEqual(state.nextDelayNanoseconds(), 1_000_000_000)
    XCTAssertEqual(state.nextDelayNanoseconds(), 2_000_000_000)
    XCTAssertEqual(state.nextDelayNanoseconds(), 4_000_000_000)
    XCTAssertEqual(state.attempts, 3)

    state.reset()

    XCTAssertEqual(state.attempts, 0)
    XCTAssertEqual(state.nextDelayNanoseconds(), 1_000_000_000)
  }

  func testSyncReconnectStateUsesHeartbeatReconnectFloor() {
    var state = SyncReconnectState()

    XCTAssertEqual(state.nextDelayNanoseconds(forCloseCodeRawValue: 4001), 1_500_000_000)
    XCTAssertEqual(state.attempts, 1)
    XCTAssertEqual(state.nextDelayNanoseconds(), 2_000_000_000)
  }

  func testSyncConnectionEndpointAttemptsTryPrimaryPortForEveryAddressFirst() {
    let addresses = [
      "aruls-mac-studio.tail7497a6.ts.net",
      "100.75.20.63",
      "192.168.1.240",
    ]
    let ports = syncConnectPortCandidates(primaryPort: 8876, addresses: addresses)

    XCTAssertEqual(
      Array(syncConnectionEndpointAttempts(addresses: addresses, ports: ports).prefix(4)),
      [
        SyncConnectionEndpointAttempt(address: "aruls-mac-studio.tail7497a6.ts.net", port: 8876),
        SyncConnectionEndpointAttempt(address: "100.75.20.63", port: 8876),
        SyncConnectionEndpointAttempt(address: "192.168.1.240", port: 8876),
        SyncConnectionEndpointAttempt(address: "aruls-mac-studio.tail7497a6.ts.net", port: 8787),
      ]
    )
  }

  func testSyncAddressRaceReturnsEarlyWhenProvenRouteIsLive() async {
    let recorder = SyncProbeRecorder()
    let result = await syncRaceAddressCandidates(
      addresses: ["192.168.1.10", "100.64.0.10", "192.168.1.11"],
      port: 8787,
      provenAddress: "100.64.0.10",
      probe: { host, _, _ in
        await recorder.record(host)
        return host == "100.64.0.10"
      }
    )

    let probed = await recorder.hosts
    XCTAssertEqual(result, ["100.64.0.10", "192.168.1.10", "192.168.1.11"])
    XCTAssertEqual(probed, ["100.64.0.10"])
  }

  func testSyncAddressRaceFallsBackAfterFailedProvenRoute() async {
    let recorder = SyncProbeRecorder()
    let result = await syncRaceAddressCandidates(
      addresses: ["192.168.1.10", "100.64.0.10", "192.168.1.11"],
      port: 8787,
      provenAddress: "192.168.1.10",
      probe: { host, _, _ in
        await recorder.record(host)
        return host == "192.168.1.11"
      }
    )

    let probed = await recorder.hosts
    XCTAssertEqual(result.first, "192.168.1.11")
    XCTAssertEqual(result.last, "192.168.1.10")
    XCTAssertEqual(Set(probed), Set([
      "192.168.1.10",
      "100.64.0.10",
      "192.168.1.11",
    ]))
  }

  func testSyncRankedAttemptsReachRelayBeforeTailnetFallbackPorts() {
    let relay = "wss://relay.ade-app.dev/connect/machinekey123"
    let addresses = ["100.75.20.63"]
    let legacyLargeSweep = Array(8787...8999)
    let directAttempts = syncConnectionEndpointAttempts(
      addresses: addresses,
      ports: legacyLargeSweep
    )
    let attempts = syncRankedEndpointAttempts(
      directAttempts: directAttempts,
      relayRoutes: [relay],
      relayPort: 8787
    )

    XCTAssertEqual(attempts.first, SyncConnectionEndpointAttempt(address: "100.75.20.63", port: 8787))
    XCTAssertEqual(attempts.dropFirst().first, SyncConnectionEndpointAttempt(address: relay, port: 8787))
    XCTAssertEqual(attempts.firstIndex { $0.address == relay }, 1)
  }

  func testSyncRankedAttemptsPutLiveLanBeforeStaleLanTailnetAndRelay() {
    let relay = "wss://relay.ade-app.dev/connect/machinekey123"
    let addresses = ["192.168.1.100", "192.168.1.240", "100.75.20.63"]
    let ports = syncConnectPortCandidates(primaryPort: 8787, addresses: addresses)
    let directAttempts = syncConnectionEndpointAttempts(addresses: addresses, ports: ports)
    let attempts = syncRankedEndpointAttempts(
      directAttempts: directAttempts,
      relayRoutes: [relay],
      relayPort: 8787,
      liveDirectAddresses: ["192.168.1.240"]
    )

    XCTAssertEqual(Array(attempts.prefix(3)), [
      SyncConnectionEndpointAttempt(address: "192.168.1.240", port: 8787),
      SyncConnectionEndpointAttempt(address: "192.168.1.100", port: 8787),
      SyncConnectionEndpointAttempt(address: "100.75.20.63", port: 8787),
    ])
    XCTAssertEqual(attempts.dropFirst(3).first, SyncConnectionEndpointAttempt(address: relay, port: 8787))
  }

  func testSyncRankingKeepsLiveDirectAheadOfStickyRelayAndLastGoodWithinKind() {
    let relay = "wss://relay.ade-app.dev/connect/machinekey123"
    let liveLan = "192.168.1.240"
    let states = [
      HostConnectionEndpointState(endpoint: liveLan, lastSucceededAt: 100),
      HostConnectionEndpointState(endpoint: relay, lastSucceededAt: 200),
    ]
    let liveDirectAttempts = syncConnectionEndpointAttempts(
      addresses: [liveLan],
      ports: [8787, 8788]
    )
    let attempts = syncRankedEndpointAttempts(
      directAttempts: liveDirectAttempts,
      relayRoutes: [relay],
      relayPort: 8787,
      endpointStates: states,
      lastSuccessfulAddress: relay,
      liveDirectAddresses: [liveLan]
    )
    XCTAssertEqual(attempts.first, SyncConnectionEndpointAttempt(address: liveLan, port: 8787))
    XCTAssertEqual(attempts.dropFirst().first, SyncConnectionEndpointAttempt(address: relay, port: 8787))

    let relayOnly = syncRankedEndpointAttempts(
      directAttempts: [],
      relayRoutes: [relay],
      relayPort: 8787,
      endpointStates: states,
      lastSuccessfulAddress: relay
    )
    XCTAssertEqual(relayOnly.first, SyncConnectionEndpointAttempt(address: relay, port: 8787))

    let olderLan = "192.168.1.8"
    let lastGoodLan = "192.168.1.9"
    let lanAttempts = syncRankedEndpointAttempts(
      directAttempts: syncConnectionEndpointAttempts(
        addresses: [olderLan, lastGoodLan],
        ports: [8787]
      ),
      relayRoutes: [],
      relayPort: 8787,
      endpointStates: [
        HostConnectionEndpointState(endpoint: olderLan, lastSucceededAt: 100),
        HostConnectionEndpointState(endpoint: lastGoodLan, lastSucceededAt: 200),
      ]
    )
    XCTAssertEqual(lanAttempts.first, SyncConnectionEndpointAttempt(address: lastGoodLan, port: 8787))
    XCTAssertEqual(lanAttempts.dropFirst().first, SyncConnectionEndpointAttempt(address: olderLan, port: 8787))
  }

  func testSyncEndpointSuccessStateUpdatesOnlyTheWinningRoute() {
    let states = [
      HostConnectionEndpointState(endpoint: "192.168.1.8", lastSucceededAt: 100),
      HostConnectionEndpointState(endpoint: "100.75.20.63", lastSucceededAt: 200),
    ]
    let updated = syncEndpointStatesMarkingSucceeded(
      states,
      endpoint: "wss://relay.ade-app.dev/connect/machinekey123",
      at: 300,
      retaining: [
        "192.168.1.8",
        "100.75.20.63",
        "wss://relay.ade-app.dev/connect/machinekey123",
      ]
    )

    XCTAssertEqual(updated.first { $0.endpoint == "192.168.1.8" }?.lastSucceededAt, 100)
    XCTAssertEqual(updated.first { $0.endpoint == "100.75.20.63" }?.lastSucceededAt, 200)
    XCTAssertEqual(updated.first { $0.endpoint.hasPrefix("wss://") }?.lastSucceededAt, 300)
  }

  func testSyncProjectSwitchRelayCandidatesMergeOnlyForSameHost() {
    let previousProfile = HostConnectionProfile(
      hostIdentity: "host-1",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-1",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "host-1",
      lastSuccessfulAddress: "100.75.20.63",
      savedAddressCandidates: ["100.75.20.63"],
      discoveredLanAddresses: [],
      tailscaleAddress: "100.75.20.63",
      savedRelayCandidates: ["wss://relay.ade.dev/connect/old"]
    )

    XCTAssertEqual(
      syncProjectSwitchRelayCandidates(
        connectionHosts: [
          "192.168.1.240",
          "wss://relay.ade.dev/connect/new",
        ],
        previousProfile: previousProfile,
        targetHostIdentity: "host-1"
      ),
      [
        "wss://relay.ade.dev/connect/new",
        "wss://relay.ade.dev/connect/old",
      ]
    )

    XCTAssertEqual(
      syncProjectSwitchRelayCandidates(
        connectionHosts: ["192.168.1.240"],
        previousProfile: previousProfile,
        targetHostIdentity: "host-2"
      ),
      [],
      "A project switch to a different host must not inherit the old host's relay URL."
    )
  }

  func testRelayRequiresTheSameSignedInAccount() {
    XCTAssertEqual(
      syncRelayAuthorizationState(
        hasRelayCandidates: true,
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: nil
      ),
      .requires(.signInRequired)
    )
    XCTAssertEqual(
      syncRelayAuthorizationState(
        hasRelayCandidates: true,
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: "user_other"
      ),
      .requires(.sameAccountRequired)
    )
    XCTAssertEqual(
      syncRelayAuthorizationState(
        hasRelayCandidates: true,
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: "user_123"
      ),
      .eligible
    )
  }

  func testRelayWinnerIsRejectedAfterSignOutOrAccountSwitch() {
    let used = AccountPairingAuthorization(ownerId: "user_123", generation: 7)

    XCTAssertNil(
      syncRelayReconnectAuthorizationRequirement(
        usedAuthorization: used,
        currentAuthorization: used,
        relayAccountOwnerId: "user_123"
      )
    )
    XCTAssertEqual(
      syncRelayReconnectAuthorizationRequirement(
        usedAuthorization: used,
        currentAuthorization: nil,
        relayAccountOwnerId: "user_123"
      ),
      .signInRequired
    )
    XCTAssertEqual(
      syncRelayReconnectAuthorizationRequirement(
        usedAuthorization: used,
        currentAuthorization: AccountPairingAuthorization(ownerId: "user_123", generation: 8),
        relayAccountOwnerId: "user_123"
      ),
      .signInRequired
    )
    XCTAssertEqual(
      syncRelayReconnectAuthorizationRequirement(
        usedAuthorization: used,
        currentAuthorization: AccountPairingAuthorization(ownerId: "user_other", generation: 8),
        relayAccountOwnerId: "user_123"
      ),
      .sameAccountRequired
    )
  }

  func testRelayHostRejectionBecomesTypedAccountRequirement() {
    XCTAssertEqual(
      syncRelayAuthorizationRequirementForHostRejection(
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: nil
      ),
      .signInRequired
    )
    XCTAssertEqual(
      syncRelayAuthorizationRequirementForHostRejection(
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: "user_other"
      ),
      .sameAccountRequired
    )
    XCTAssertEqual(
      syncRelayAuthorizationRequirementForHostRejection(
        relayAccountOwnerId: "user_123",
        currentAccountOwnerId: "user_123"
      ),
      .signInRequired,
      "A rejected fresh proof is an account-session problem, not a revoked device pairing."
    )
  }

  func testRelayPolicyFailureDoesNotConsumeReconnectBudget() {
    XCTAssertFalse(
      syncShouldConsumeReconnectRetryBudget(for: SyncRelayAuthorizationRequirement.signInRequired)
    )
    XCTAssertFalse(
      syncShouldConsumeReconnectRetryBudget(for: SyncRelayAuthorizationRequirement.sameAccountRequired)
    )
    XCTAssertTrue(
      syncShouldConsumeReconnectRetryBudget(
        for: NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut)
      )
    )
  }

  func testRelayAccountProofIsAddedOnlyToRelayHello() {
    XCTAssertNil(
      syncRelayAccountTokenForPairedHello(
        host: "192.168.1.2",
        accountToken: "fresh-clerk-token"
      )
    )
    XCTAssertEqual(
      syncRelayAccountTokenForPairedHello(
        host: "wss://relay.ade.app/connect/machine-key",
        accountToken: "fresh-clerk-token"
      ),
      "fresh-clerk-token"
    )
  }

  func testLocalAccountSignOutSurvivesRelaunchAndCachedAuthEvents() {
    let suite = "ade.account-sign-out.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    let currentLaunch = AccountLocalSignOutState(defaults: defaults)
    currentLaunch.suppress()

    let relaunched = AccountLocalSignOutState(defaults: defaults)
    XCTAssertTrue(relaunched.isSuppressed)
    XCTAssertFalse(
      accountSessionTokenIsAllowed(
        localSignOutSuppressed: relaunched.isSuppressed,
        phaseIsSignedIn: true,
        identityUserId: "user_123",
        clerkUserId: "user_123"
      ),
      "A matching cached Clerk user must not restore account access after local sign-out."
    )
  }

  func testOnlyActiveClerkSessionPublishesAccountAccess() {
    XCTAssertTrue(accountSessionStatusAllowsAccess(.active))
    XCTAssertFalse(accountSessionStatusAllowsAccess(.expired))
    XCTAssertFalse(accountSessionStatusAllowsAccess(.ended))
    XCTAssertFalse(accountSessionStatusAllowsAccess(.revoked))
    XCTAssertFalse(accountSessionStatusAllowsAccess(nil))
  }

  func testFreshRelayTokenPolicySkipsClerkCacheAtMaximumExpirationBuffer() {
    XCTAssertEqual(
      AccountRelayTokenPolicy.production,
      AccountRelayTokenPolicy(expirationBuffer: 60, skipCache: true)
    )
  }

  func testFreshRelayTokenSeamDiscardsSignOutOrAccountSwitchAfterFetch() {
    let requested = AccountPairingAuthorization(ownerId: "user-a", generation: 8)
    XCTAssertEqual(
      accountFreshRelaySession(
        requestedAuthorization: requested,
        currentAuthorization: requested,
        token: "fresh-token"
      )?.token,
      "fresh-token"
    )
    XCTAssertNil(accountFreshRelaySession(
      requestedAuthorization: requested,
      currentAuthorization: AccountPairingAuthorization(ownerId: "user-b", generation: 9),
      token: "stale-token"
    ))
    XCTAssertNil(accountFreshRelaySession(
      requestedAuthorization: requested,
      currentAuthorization: nil,
      token: "stale-token"
    ))
  }

  func testMobileLaunchAccessRequiresAnExplicitChoiceAfterStartingSignedOut() {
    var signedOutLaunch = MobileLaunchAccessPolicy()
    signedOutLaunch.observeInitialAccountPhase(.loading)
    XCTAssertFalse(signedOutLaunch.checkedInitialAccountState)
    signedOutLaunch.observeInitialAccountPhase(.signedOut)
    XCTAssertTrue(signedOutLaunch.checkedInitialAccountState)
    XCTAssertFalse(signedOutLaunch.hasAccess)

    // A later interactive sign-in must leave the gate mounted so its machine
    // choice can finish; the sign-in sheet grants access explicitly on Done or
    // after a successful account-machine pairing.
    signedOutLaunch.observeInitialAccountPhase(.signedIn)
    XCTAssertFalse(signedOutLaunch.hasAccess)
    signedOutLaunch.grantAccess()
    XCTAssertTrue(signedOutLaunch.hasAccess)

    var cachedSignedInLaunch = MobileLaunchAccessPolicy()
    cachedSignedInLaunch.observeInitialAccountPhase(.signedIn)
    XCTAssertTrue(cachedSignedInLaunch.hasAccess)

    // The phone holds an account: in at once, out when it settles signed out.
    var storedOwnerLaunch = MobileLaunchAccessPolicy(storedOwner: true)
    storedOwnerLaunch.observeInitialAccountPhase(.loading)
    XCTAssertTrue(storedOwnerLaunch.hasAccess)
    storedOwnerLaunch.observeInitialAccountPhase(.signedOut)
    XCTAssertFalse(storedOwnerLaunch.hasAccess)
  }

  func testOpenPanesSurviveANewProjectIdOnlyForTheSameFolderOnTheSameComputer() {
    func keeps(_ next: String?, root: String?, host: String?) -> Bool {
      syncProjectChangeKeepsOpenPanes(
        previousId: "p1", nextId: next,
        previousRoot: "/code/app", nextRoot: root,
        previousHost: "mac-1", nextHost: host
      )
    }
    XCTAssertTrue(keeps("p2", root: "/code/app", host: "mac-1"))
    XCTAssertFalse(keeps("p2", root: "/code/app", host: "mac-2"))
    XCTAssertFalse(keeps("p2", root: "/code/other", host: "mac-1"))
    XCTAssertFalse(keeps("p2", root: "/code/app", host: nil))
    XCTAssertFalse(keeps(nil, root: nil, host: "mac-1"))
  }

  func testLaunchOpensAsStoredOwnerOnlyWithoutASignOutAndOverItsOwnData() {
    func owner(_ ownerId: String?, data: String?, pending: Bool = false, suppressed: Bool = false) -> String? {
      accountLaunchOwner(ownerId: ownerId, dataOwnerId: data, signOutPending: pending, signOutSuppressed: suppressed)
    }
    XCTAssertEqual(owner("user_a", data: "user_a"), "user_a")
    XCTAssertNil(owner("user_a", data: "user_a", pending: true))
    XCTAssertNil(owner("user_a", data: "user_a", suppressed: true))
    XCTAssertNil(owner("user_a", data: "user_b"))
    XCTAssertNil(owner("user_a", data: nil))
    XCTAssertNil(owner(nil, data: "user_a"))
    XCTAssertNil(owner(" ", data: " "))
  }

  func testOnlySuccessfulInteractiveSignInClearsLocalSignOutBoundary() {
    let suite = "ade.account-sign-in.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    let state = AccountLocalSignOutState(defaults: defaults)
    state.suppress()
    XCTAssertTrue(state.isSuppressed)

    state.clearAfterInteractiveSignIn()

    XCTAssertFalse(state.isSuppressed)
    XCTAssertTrue(
      accountSessionTokenIsAllowed(
        localSignOutSuppressed: state.isSuppressed,
        phaseIsSignedIn: true,
        identityUserId: "user_123",
        clerkUserId: "user_123"
      )
    )
    XCTAssertFalse(
      accountSessionTokenIsAllowed(
        localSignOutSuppressed: state.isSuppressed,
        phaseIsSignedIn: true,
        identityUserId: "user_123",
        clerkUserId: "user_other"
      ),
      "ADE must never mint a token for a cached Clerk identity different from the published account."
    )
  }

  @MainActor
  func testAccountPairingDiscardsDeferredHelloAfterLocalSignOut() async {
    let suite = "ade.account-pairing-sign-out.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    let localSignOut = AccountLocalSignOutState(defaults: defaults)
    let authorization = AccountPairingAuthorization(ownerId: "user_123", generation: 7)
    let hello = DeferredAccountPairingHello<String>()
    var currentGeneration: UInt64 = 7
    var credentialPersisted = false
    var profilePersisted = false
    var connectionActivated = false

    let pairing = Task { @MainActor in
      try await performAuthorizedAccountPairingCommit(
        authorization: authorization,
        receiveHello: { await hello.wait() },
        prepare: { $0 },
        isAuthorized: { candidate in
          accountPairingCommitIsAuthorized(
            candidate,
            currentGeneration: currentGeneration,
            localSignOutSuppressed: localSignOut.isSuppressed,
            phaseIsSignedIn: true,
            identityUserId: "user_123",
            clerkUserId: "user_123"
          )
        },
        commit: { _ in
          credentialPersisted = true
          profilePersisted = true
          connectionActivated = true
        }
      )
    }

    while !hello.isWaiting { await Task.yield() }
    localSignOut.suppress()
    currentGeneration &+= 1
    hello.resume(returning: "hello_ok")

    do {
      try await pairing.value
      XCTFail("Pairing must not commit after local sign-out.")
    } catch {
      XCTAssertTrue(error is AccountPairingAuthorizationChangedError)
    }
    XCTAssertFalse(credentialPersisted)
    XCTAssertFalse(profilePersisted)
    XCTAssertFalse(connectionActivated)
  }

  @MainActor
  func testAccountPairingDiscardsDeferredHelloAfterOwnerSwitch() async {
    let authorization = AccountPairingAuthorization(ownerId: "user_a", generation: 11)
    let hello = DeferredAccountPairingHello<String>()
    var currentGeneration: UInt64 = 11
    var currentOwnerId = "user_a"
    var didCommit = false

    let pairing = Task { @MainActor in
      try await performAuthorizedAccountPairingCommit(
        authorization: authorization,
        receiveHello: { await hello.wait() },
        prepare: { $0 },
        isAuthorized: { candidate in
          accountPairingCommitIsAuthorized(
            candidate,
            currentGeneration: currentGeneration,
            localSignOutSuppressed: false,
            phaseIsSignedIn: true,
            identityUserId: currentOwnerId,
            clerkUserId: currentOwnerId
          )
        },
        commit: { _ in didCommit = true }
      )
    }

    while !hello.isWaiting { await Task.yield() }
    currentOwnerId = "user_b"
    currentGeneration &+= 1
    hello.resume(returning: "hello_ok")

    do {
      try await pairing.value
      XCTFail("Pairing must not commit under a different ADE account.")
    } catch {
      XCTAssertTrue(error is AccountPairingAuthorizationChangedError)
    }
    XCTAssertFalse(didCommit)
  }

  @MainActor
  func testAccountPairingSupersededDuringFreshTokenRefreshNeverSendsHello() async {
    let freshToken = DeferredAccountPairingHello<String>()
    var candidateIsCurrent = true
    var helloWasSent = false

    let pairing = Task { @MainActor in
      try await performCurrentAccountPairingRelayHello(
        refreshSession: { await freshToken.wait() },
        isCurrentCandidate: { candidateIsCurrent },
        sendHello: { token in
          helloWasSent = true
          return "hello-for-\(token)"
        }
      )
    }

    while !freshToken.isWaiting { await Task.yield() }
    candidateIsCurrent = false
    freshToken.resume(returning: "fresh-token")

    do {
      _ = try await pairing.value
      XCTFail("A superseded candidate must stop after token refresh.")
    } catch {
      XCTAssertTrue(error is AccountPairingConnectionSupersededError)
    }
    XCTAssertFalse(helloWasSent)
  }

  @MainActor
  func testAccountPairingSupersededDuringHelloNeverCommitsCredentials() async {
    let hello = DeferredAccountPairingHello<String>()
    var candidateIsCurrent = true
    var helloWasSent = false
    var credentialsCommitted = false

    let pairing = Task { @MainActor in
      let response = try await performCurrentAccountPairingRelayHello(
        refreshSession: { "fresh-token" },
        isCurrentCandidate: { candidateIsCurrent },
        sendHello: { _ in
          helloWasSent = true
          return await hello.wait()
        }
      )
      return try await performAuthorizedAccountPairingCommit(
        authorization: AccountPairingAuthorization(ownerId: "user-a", generation: 1),
        receiveHello: { response },
        prepare: { $0 },
        isAuthorized: { _ in true },
        isCurrentCandidate: { candidateIsCurrent },
        commit: { value in
          credentialsCommitted = true
          return value
        }
      )
    }

    while !hello.isWaiting { await Task.yield() }
    candidateIsCurrent = false
    hello.resume(returning: "hello_ok")

    do {
      _ = try await pairing.value
      XCTFail("A superseded hello must not reach credential commit.")
    } catch {
      XCTAssertTrue(error is AccountPairingConnectionSupersededError)
    }
    XCTAssertTrue(helloWasSent)
    XCTAssertFalse(credentialsCommitted)
  }

  func testSignedOutRelayPolicyKeepsDirectRoutesAndSkipsRelay() {
    let relay = "wss://relay.ade.app/connect/manual-host"
    let profile = HostConnectionProfile(
      hostIdentity: "manual-host",
      hostName: "My Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "manual-host",
      lastSuccessfulAddress: relay,
      savedAddressCandidates: ["192.168.1.2", "100.75.20.63"],
      discoveredLanAddresses: ["192.168.1.2"],
      tailscaleAddress: "100.75.20.63",
      savedRelayCandidates: [relay],
      relayAccountOwnerId: "user_123"
    )
    let candidates = [relay, "192.168.1.2", "100.75.20.63"]

    XCTAssertEqual(
      syncAddressesAllowedByRelayPolicy(
        candidates,
        profile: profile,
        currentAccountOwnerId: nil
      ),
      ["192.168.1.2", "100.75.20.63"]
    )
    XCTAssertEqual(
      syncAddressesAllowedByRelayPolicy(
        candidates,
        profile: profile,
        currentAccountOwnerId: "user_123"
      ),
      candidates
    )
  }

  /// Two machines can share a hint — a DHCP-reused address, the previous
  /// machine's route still current while the next one is saved, a display
  /// name — but different device identities mean two pairings, and both stay.
  /// An older profile that never learned its identity may fold into the
  /// identified one but never replaces it, even when it is newer.
  @MainActor
  func testSavedProfilesKeepEveryIdentifiedMachineThroughSharedHints() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    func profile(identity: String?, name: String, address: String, updatedAt: String) -> HostConnectionProfile {
      HostConnectionProfile(
        hostIdentity: identity,
        hostName: name,
        port: 8787,
        authKind: "paired",
        pairedDeviceId: "phone",
        lastRemoteDbVersion: 0,
        lastHostDeviceId: identity,
        lastSuccessfulAddress: address,
        savedAddressCandidates: [address],
        discoveredLanAddresses: [address],
        tailscaleAddress: nil,
        updatedAt: updatedAt
      )
    }
    let studio = profile(identity: "studio-id", name: "Mac Studio", address: "192.168.1.113", updatedAt: "2026-10-06T06:00:00Z")
    // Same last address as the studio: the stale-route case.
    let windows = profile(identity: "windows-id", name: "windows", address: "192.168.1.113", updatedAt: "2026-10-06T06:01:00Z")
    service.installSavedProfileForTesting(studio, token: "studio-secret")
    service.installSavedProfileForTesting(windows, token: "windows-secret")
    XCTAssertEqual(
      Set(service.savedProfilesForTesting().compactMap(\.hostIdentity)),
      ["studio-id", "windows-id"],
      "A shared address must not merge two machines."
    )

    // A newer identity-less profile with the studio's name.
    let legacy = profile(identity: nil, name: "Mac Studio", address: "10.0.0.9", updatedAt: "2026-10-06T07:00:00Z")
    service.installSavedProfileForTesting(legacy, token: "legacy-secret")
    let saved = service.savedProfilesForTesting()
    XCTAssertEqual(Set(saved.compactMap(\.hostIdentity)), ["studio-id", "windows-id"])
    XCTAssertFalse(saved.contains { $0.hostIdentity == nil }, "The identity-less profile must not replace the identified one.")
    XCTAssertEqual(saved.count, 2)
    XCTAssertTrue(service.hasCredentialForTesting(studio))
    XCTAssertTrue(service.hasCredentialForTesting(windows))
  }

  /// Disconnecting the primary machine means it stays off until the user
  /// connects it again: Settings lists it as available (with Connect), not as
  /// a primary that cannot be reached, and a machine the user connects next
  /// becomes primary instead of a fleet machine beside nothing.
  /// Bonjour resolves the same machine with and without its IPv6 addresses
  /// from one browse to the next. A resolution that only drops addresses the
  /// profile holds keeps the fuller list (re-saving on every flip froze the
  /// main thread); one that brings a new address replaces it.
  @MainActor
  func testDiscoveryKeepsFullerLanRoutesWhenAResolutionOnlyDropsAddresses() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let studio = HostConnectionProfile(
      hostIdentity: "studio-id",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "studio-id",
      lastSuccessfulAddress: "192.168.1.113",
      savedAddressCandidates: ["192.168.1.113"],
      discoveredLanAddresses: ["192.168.1.113"],
      tailscaleAddress: nil
    )
    service.installSavedProfileForTesting(studio, token: "studio-secret", makeActive: true)
    func resolution(_ addresses: [String]) -> DiscoveredSyncHost {
      DiscoveredSyncHost(
        id: "studio-id",
        serviceName: "ADE Sync studio 8787",
        hostName: "Mac Studio",
        hostIdentity: "studio-id",
        port: 8787,
        addresses: addresses,
        tailscaleAddress: nil,
        runtimeKind: "daemon",
        runtimeVersion: "1.0.0",
        projectIds: [],
        projectNames: [],
        projectCount: 0,
        lastResolvedAt: "2026-05-10T10:00:00.000Z"
      )
    }
    let full = ["192.168.1.113", "2605:a601::2"]

    service.applyDiscoveredHostsForTesting([resolution(full)])
    XCTAssertEqual(service.activeHostProfile?.discoveredLanAddresses, full)

    service.applyDiscoveredHostsForTesting([resolution(["192.168.1.113"])])
    XCTAssertEqual(service.activeHostProfile?.discoveredLanAddresses, full, "A dropped IPv6 address is resolver noise at first.")

    service.applyDiscoveredHostsForTesting([resolution(["10.0.0.9"])])
    XCTAssertEqual(service.activeHostProfile?.discoveredLanAddresses, ["10.0.0.9"], "A new address is a move, not noise.")
  }

  // Several ADE installs on one computer (ADE, ADE Beta, a dev home) share its
  // addresses and name, each on its own port. Matching an advertisement by
  // address took another install's port: the phone dialed the wrong ADE on
  // Wi-Fi, was refused, and fell back to the relay.
  @MainActor
  func testDiscoveryMatchesTheSavedInstallByDeviceIdNotSharedAddress() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let beta = HostConnectionProfile(
      hostIdentity: "studio-beta-id",
      hostName: "Mac Studio",
      port: 8793,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "studio-beta-id",
      lastSuccessfulAddress: "192.168.1.113",
      savedAddressCandidates: ["192.168.1.113"],
      discoveredLanAddresses: ["192.168.1.113"],
      tailscaleAddress: nil
    )
    service.installSavedProfileForTesting(beta, token: "beta-secret", makeActive: true)
    func advertisement(id: String, port: Int, identified: Bool = true) -> DiscoveredSyncHost {
      DiscoveredSyncHost(
        id: id,
        serviceName: "ADE Sync Mac Studio \(port)",
        hostName: "Mac Studio",
        hostIdentity: identified ? id : nil,
        port: port,
        addresses: ["192.168.1.113"],
        tailscaleAddress: nil,
        runtimeKind: "daemon",
        runtimeVersion: "1.0.0",
        projectIds: [],
        projectNames: [],
        projectCount: 0,
        lastResolvedAt: "2026-05-10T10:00:00.000Z"
      )
    }

    service.applyDiscoveredHostsForTesting([
      advertisement(id: "studio-stable-id", port: 8787),
      advertisement(id: "studio-beta-id", port: 8794),
    ])

    XCTAssertEqual(service.activeHostProfile?.port, 8794, "The saved install follows its own advertisement.")
    let attempts = try service.endpointAttemptPlan(for: try XCTUnwrap(service.activeHostProfile), preferLiveCandidatesOnly: true)
    let lan = attempts.filter { $0.address == "192.168.1.113" }
    XCTAssertEqual(lan.first?.port, 8794, "The first Wi-Fi dial goes to this install's port.")
    XCTAssertFalse(lan.contains { $0.port == 8787 }, "Never another install's live port.")

    // An older brain that sends no identity, on the shared address but
    // another port, is another install: the saved one keeps its own port.
    service.applyDiscoveredHostsForTesting([advertisement(id: "studio-anonymous", port: 8787, identified: false)])
    XCTAssertEqual(service.activeHostProfile?.port, 8794, "An address match alone never moves the saved install to another port.")
  }

  @MainActor
  func testUserDisconnectedPrimaryListsAsAvailable() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let studio = HostConnectionProfile(
      hostIdentity: "studio-id",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "studio-id",
      lastSuccessfulAddress: "192.168.1.113",
      savedAddressCandidates: ["192.168.1.113"],
      discoveredLanAddresses: ["192.168.1.113"],
      tailscaleAddress: nil
    )
    service.installSavedProfileForTesting(studio, token: "studio-secret", makeActive: true)
    let fleet = MachineFleet()

    service.disconnectForUserConnectionChange()

    let row = try XCTUnwrap(settingsMachines(
      syncService: service,
      account: AccountService.shared,
      fleet: fleet,
      hidden: HiddenMachineStore.shared
    ).first { $0.machineKey == "machine:studio-id" })
    XCTAssertEqual(row.link, .available)
    XCTAssertFalse(row.isConnectedSet)
    XCTAssertFalse(service.primaryIsAttached)
    XCTAssertEqual(service.focusedMachineKey, "machine:studio-id", "The pairing is kept; only the connection is off.")
  }

  /// Privacy: the ADE Cloud computers, saved chats and wake messages of the
  /// last account never reach the next one, also across a relaunch.
  @MainActor
  func testAccountChangeDropsTheLastAccountsCloudComputersAndSavedChats() throws {
    let defaultsKey = SyncService.cloudMachineFleetKeysDefaultsKey
    UserDefaults.standard.set(["machine:old-cloud"], forKey: defaultsKey)
    defer { UserDefaults.standard.removeObject(forKey: defaultsKey) }
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let fleet = MachineFleet()
    fleet.attach(service)
    service.cloudSavedChats = [try JSONDecoder().decode(CloudSavedChatRow.self, from: Data("""
      {"machineKey": "old-cloud-key", "chatId": "chat-1", "title": "Old account chat",
       "projectKey": "github.com/octocat/hello-world", "updatedAt": 1}
      """.utf8))]
    service.cloudServerInstances = [CloudServerInstance(
      id: "box-1", name: "Old Cloud", status: "asleep", pastDue: false,
      metadata: ["ade_machine_key": "old-cloud-key"]
    )]
    service.recordCloudWakeFailure(fleetKey: "machine:old-cloud", message: "Old Cloud did not answer.")
    XCTAssertTrue(service.cloudMachineFleetKeys.contains("machine:old-cloud"))

    fleet.reset()

    XCTAssertTrue(service.cloudSavedChats.isEmpty)
    XCTAssertTrue(service.cloudServerInstances.isEmpty)
    XCTAssertTrue(service.cloudMachineFleetKeys.isEmpty)
    XCTAssertTrue(service.cloudWakeFailures.isEmpty)
    // A wake of the last account that fails after the change stays dropped.
    service.recordCloudWakeFailure(fleetKey: "machine:old-cloud", message: "Old Cloud did not answer.")
    XCTAssertTrue(service.cloudWakeFailures.isEmpty)
    XCTAssertTrue(fleet.restingCloudMachines.isEmpty)
    XCTAssertEqual(UserDefaults.standard.stringArray(forKey: defaultsKey) ?? [], [], "A relaunch must not bring the old account's cloud computers back.")
  }

  /// Stop before any turn runs takes back only what never reached the
  /// computer: every queued message is cancelled, and the turn needs a stop
  /// too when one message already left or a take-back failed. A chat held by
  /// a provider sign-in is not "working": it waits for the person.
  @MainActor
  func testCloudHeldStopTakesBackQueuedOnlyAndSignInWaitIsNotWorking() async {
    final class Cancels { var ids: [String] = [] }
    func thread(_ states: [String], refusing: Set<String> = [], cancels: Cancels = Cancels()) -> WorkCloudHeldThread {
      WorkCloudHeldThread(
        messages: states.enumerated().map { CloudChatQueuedMessage(messageId: "send-\($0.offset)", state: $0.element, text: "Run the tests.") },
        onCancel: { id in
          cancels.ids.append(id)
          return refusing.contains(id) ? "It already reached the computer." : nil
        },
        onPutBack: nil,
        onDismiss: { _ in }
      )
    }

    let allQueued = Cancels()
    let clean = await thread(["queued", "queued"], cancels: allQueued).takeBackQueued()
    XCTAssertTrue(clean.nothingReachedComputer)
    XCTAssertNil(clean.failure)
    XCTAssertEqual(allQueued.ids, ["send-0", "send-1"])

    let refused = Cancels()
    let failed = await thread(["queued", "queued"], refusing: ["send-1"], cancels: refused).takeBackQueued()
    XCTAssertFalse(failed.nothingReachedComputer, "A take-back that failed may have started a turn: the turn must be stopped too.")
    XCTAssertEqual(failed.failure, "It already reached the computer.")
    XCTAssertEqual(refused.ids, ["send-0", "send-1"], "One refusal must not skip the other queued messages.")

    let leftAlready = Cancels()
    let sent = await thread(["sending", "queued"], cancels: leftAlready).takeBackQueued()
    XCTAssertFalse(sent.nothingReachedComputer, "A message on its way to the agent can start a turn.")
    XCTAssertNil(sent.failure)
    XCTAssertEqual(leftAlready.ids, ["send-1"], "Only a queued message is taken back.")

    for (states, working) in [
      (["queued"], true),
      (["sending"], true),
      (["delivered"], true),
      (["waiting_for_sign_in"], false),
      (["waiting_for_sign_in", "queued"], false),
      (["queued", "waiting_for_sign_in"], false),
      (["failed"], false),
    ] {
      XCTAssertEqual(thread(states).isWorking, working, "isWorking for \(states)")
    }
  }

  @MainActor
  func testMatchingAccountRelayMetadataPreservesDirectPairingOwnership() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let direct = HostConnectionProfile(
      hostIdentity: "manual-host",
      hostName: "My Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "manual-host",
      lastSuccessfulAddress: "192.168.1.2",
      savedAddressCandidates: ["192.168.1.2"],
      discoveredLanAddresses: ["192.168.1.2"],
      tailscaleAddress: nil
    )
    service.installSavedProfileForTesting(direct, token: "manual-secret", makeActive: true)
    let machineJSON = try XCTUnwrap("""
      {
        "machineKey": "machine-key",
        "deviceId": "manual-host",
        "name": "My Mac",
        "reachableEndpoints": [
          { "kind": "relay", "url": "wss://relay.ade.app/connect/machine-key" }
        ],
        "online": true
      }
      """.data(using: .utf8))
    let machine = try JSONDecoder().decode(AccountMachine.self, from: machineJSON)

    service.adoptVerifiedAccountRelayMetadataForTesting(
      from: [machine],
      ownerId: "user_123"
    )

    let adopted = try XCTUnwrap(service.savedProfilesForTesting().first)
    XCTAssertNil(adopted.accountOwnerId, "Signing in must not convert a direct pairing into account-owned state.")
    XCTAssertEqual(adopted.relayAccountOwnerId, "user_123")
    XCTAssertEqual(adopted.savedRelayCandidates, ["wss://relay.ade.app/connect/machine-key"])

    service.removeAccountOwnedPairings(exceptOwnerId: nil)
    XCTAssertEqual(service.savedProfilesForTesting().map(\.hostIdentity), ["manual-host"])
  }

  @MainActor
  func testAccountSignOutPreservesDeviceBoundDirectMachineCredentials() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }

    let manual = HostConnectionProfile(
      hostIdentity: "manual-host",
      hostName: "My Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "manual-host",
      lastSuccessfulAddress: "192.168.1.2",
      savedAddressCandidates: ["192.168.1.2"],
      discoveredLanAddresses: ["192.168.1.2"],
      tailscaleAddress: nil
    )
    let account = HostConnectionProfile(
      hostIdentity: "account-host",
      hostName: "Account Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "account-host",
      lastSuccessfulAddress: "wss://relay.ade.app/connect/account-host",
      savedAddressCandidates: ["192.168.1.9", "100.75.20.64"],
      discoveredLanAddresses: ["192.168.1.9"],
      tailscaleAddress: "100.75.20.64",
      savedRelayCandidates: ["wss://relay.ade.app/connect/account-host"],
      accountOwnerId: "user_123",
      relayAccountOwnerId: "user_123"
    )
    service.installSavedProfileForTesting(manual, token: "manual-secret", makeActive: true)
    service.installSavedProfileForTesting(account, token: "account-secret")

    service.removeAccountOwnedPairings(exceptOwnerId: nil)

    XCTAssertEqual(
      Set(service.savedProfilesForTesting().map(\.hostIdentity)),
      Set(["manual-host", "account-host"])
    )
    XCTAssertTrue(service.hasCredentialForTesting(manual))
    XCTAssertTrue(service.hasCredentialForTesting(account))
    XCTAssertEqual(
      syncAddressesAllowedByRelayPolicy(
        ["192.168.1.9", "100.75.20.64", "wss://relay.ade.app/connect/account-host"],
        profile: account,
        currentAccountOwnerId: nil
      ),
      ["192.168.1.9", "100.75.20.64"]
    )
  }

  @MainActor
  func testAccountSwitchRemovesPreviousOwnerAndKeepsCurrentOwner() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }

    func accountProfile(host: String, owner: String) -> HostConnectionProfile {
      HostConnectionProfile(
        hostIdentity: host,
        hostName: host,
        port: 8787,
        authKind: "paired",
        pairedDeviceId: "phone",
        lastRemoteDbVersion: 0,
        lastHostDeviceId: host,
        lastSuccessfulAddress: "wss://relay.ade.app/connect/\(host)",
        savedAddressCandidates: [],
        discoveredLanAddresses: [],
        tailscaleAddress: nil,
        savedRelayCandidates: ["wss://relay.ade.app/connect/\(host)"],
        accountOwnerId: owner,
        relayAccountOwnerId: owner
      )
    }
    let previousOwner = accountProfile(host: "old-account-mac", owner: "user_old")
    let currentOwner = accountProfile(host: "current-account-mac", owner: "user_current")
    service.installSavedProfileForTesting(previousOwner, token: "old-secret")
    service.installSavedProfileForTesting(currentOwner, token: "current-secret")

    service.removeAccountOwnedPairings(exceptOwnerId: "user_current")

    XCTAssertEqual(service.savedProfilesForTesting().map(\.hostIdentity), ["current-account-mac"])
    XCTAssertFalse(service.hasCredentialForTesting(previousOwner))
    XCTAssertTrue(service.hasCredentialForTesting(currentOwner))
  }

  /// When the person signs out of this phone, none of the account's rows stay
  /// in the local copy (lists, Activity, widgets), also after a relaunch, and
  /// every saved computer goes, the one paired by code too.
  @MainActor
  func testSignOutResetsLocalCopyAndForgetsEveryComputer() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    let service = SyncService(database: database)
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    for (id, root) in [("project_studio", "/demo/studio/hello-world"), ("project_cloud", "/demo/cloud/hello-world")] {
      try database.upsertMobileProjectCache(MobileProjectSummary(
        id: id, displayName: "hello-world", rootPath: root, defaultBaseRef: "main",
        lastOpenedAt: nil, laneCount: 0, isAvailable: true, isCached: true
      ))
    }
    service.refreshProjectCatalog()
    XCTAssertEqual(Set(service.projects.map(\.id)), ["project_studio", "project_cloud"])

    // Demo Studio is paired by code; Demo Cloud was reached through the account.
    let studio = HostConnectionProfile(
      hostIdentity: "studio-device",
      hostName: "Demo Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 42,
      lastHostDeviceId: "studio-device",
      lastSuccessfulAddress: "192.168.1.2",
      savedAddressCandidates: ["192.168.1.2"],
      discoveredLanAddresses: ["192.168.1.2"],
      tailscaleAddress: nil
    )
    let cloud = HostConnectionProfile(
      hostIdentity: "cloud-device",
      hostName: "Demo Cloud",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 17,
      lastHostDeviceId: "cloud-device",
      lastSuccessfulAddress: "wss://relay.ade.app/connect/cloud-device",
      savedAddressCandidates: [],
      discoveredLanAddresses: [],
      tailscaleAddress: nil,
      savedRelayCandidates: ["wss://relay.ade.app/connect/cloud-device"],
      accountOwnerId: "user_1",
      relayAccountOwnerId: "user_1"
    )
    service.installSavedProfileForTesting(studio, token: "studio-secret")
    service.installSavedProfileForTesting(cloud, token: "cloud-secret")
    guard service.hasCredentialForTesting(studio), service.hasCredentialForTesting(cloud) else {
      throw XCTSkip("The keychain cannot store a token in this build (unsigned); run it on a signed build.")
    }
    // Writes that began before the account left: a changeset batch of its
    // connection and a project row, both still waiting for the database.
    let epochBeforeLeave = database.replicaEpoch
    let formerChanges = database.exportChangesSince(version: 0)
    let formerProject = MobileProjectSummary(
      id: "project_cloud", displayName: "hello-world", rootPath: "/demo/cloud/hello-world", defaultBaseRef: "main",
      lastOpenedAt: nil, laneCount: 0, isAvailable: true, isCached: true
    )

    service.removeAllPairingsForSignOut()

    XCTAssertThrowsError(try database.applyChanges(formerChanges, replicaEpoch: epochBeforeLeave))
    XCTAssertThrowsError(try database.upsertMobileProjectCache(formerProject, replicaEpoch: epochBeforeLeave))
    XCTAssertEqual(database.listMobileProjects().map(\.id), [])
    XCTAssertEqual(service.projects.map(\.id), [])
    XCTAssertEqual(SyncService(database: makeProjectLaneForeignKeyDatabase(baseURL: baseURL)).projects.map(\.id), [])
    XCTAssertEqual(service.savedProfilesForTesting().map(\.hostIdentity), [])
    XCTAssertFalse(service.hasCredentialForTesting(studio))
    XCTAssertFalse(service.hasCredentialForTesting(cloud))
  }

  @MainActor
  func testManualRepairDeclassifiesAccountMachineBeforeSignOut() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let accountProfile = HostConnectionProfile(
      hostIdentity: "same-host",
      hostName: "My Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "same-host",
      lastSuccessfulAddress: "wss://relay.ade.app/connect/same-host",
      savedAddressCandidates: [],
      discoveredLanAddresses: [],
      tailscaleAddress: nil,
      savedRelayCandidates: ["wss://relay.ade.app/connect/same-host"],
      accountOwnerId: "user_123",
      relayAccountOwnerId: "user_123"
    )
    var connectedProfile = accountProfile
    connectedProfile.lastSuccessfulAddress = "192.168.1.2"
    connectedProfile.savedAddressCandidates = ["192.168.1.2"]

    let repaired = syncProfileAfterDirectPairing(
      connectedProfile: connectedProfile,
      previousProfile: accountProfile,
      currentAccountOwnerId: "user_123"
    )
    XCTAssertNil(repaired.accountOwnerId)
    XCTAssertEqual(repaired.relayAccountOwnerId, "user_123")

    service.installSavedProfileForTesting(repaired, token: "manual-secret", makeActive: true)
    service.removeAccountOwnedPairings(exceptOwnerId: nil)

    let surviving = try XCTUnwrap(service.savedProfilesForTesting().first)
    XCTAssertEqual(surviving.hostIdentity, "same-host")
    XCTAssertNil(surviving.accountOwnerId)
  }

  @MainActor
  func testAccountSignOutKeepsActiveAccountMachineDeviceTrust() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let account = HostConnectionProfile(
      hostIdentity: "account-host",
      hostName: "Account Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "account-host",
      lastSuccessfulAddress: "wss://relay.ade.app/connect/account-host",
      savedAddressCandidates: ["192.168.1.9"],
      discoveredLanAddresses: ["192.168.1.9"],
      tailscaleAddress: nil,
      savedRelayCandidates: ["wss://relay.ade.app/connect/account-host"],
      accountOwnerId: "user_123",
      relayAccountOwnerId: "user_123"
    )
    service.installSavedProfileForTesting(account, token: "account-secret", makeActive: true)

    service.removeAccountOwnedPairings(exceptOwnerId: nil)

    XCTAssertEqual(service.savedProfilesForTesting().map(\.hostIdentity), ["account-host"])
    XCTAssertEqual(service.activeHostProfile?.hostIdentity, "account-host")
    XCTAssertTrue(service.hasCredentialForTesting(account))
    XCTAssertEqual(
      syncAddressesAllowedByRelayPolicy(
        ["wss://relay.ade.app/connect/account-host", "192.168.1.9"],
        profile: account,
        currentAccountOwnerId: nil
      ),
      ["192.168.1.9"]
    )
  }

  func testSyncReducedLoadStartsConservativeThenPromotesOnHealthySamples() {
    XCTAssertTrue(
      syncPrefersReducedNetworkLoad(
        currentAddress: "100.75.20.63",
        usesWiFi: true,
        usesCellular: false,
        usesWiredEthernet: false,
        isExpensive: false,
        isConstrained: false
      )
    )

    XCTAssertFalse(
      syncShouldUseReducedNetworkLoad(
        initialPreference: true,
        isConstrained: false,
        forcedReduced: false,
        healthySampleCount: 3,
        poorSampleCount: 0
      )
    )
  }

  func testSyncReducedLoadStaysOnForConstrainedOrStrainedLinks() {
    XCTAssertTrue(
      syncShouldUseReducedNetworkLoad(
        initialPreference: false,
        isConstrained: true,
        forcedReduced: false,
        healthySampleCount: 5,
        poorSampleCount: 0
      )
    )
    XCTAssertTrue(
      syncShouldUseReducedNetworkLoad(
        initialPreference: false,
        isConstrained: false,
        forcedReduced: false,
        healthySampleCount: 5,
        poorSampleCount: 1
      )
    )
  }

  func testSyncLoadSampleDoesNotTreatBacklogAsWeakConnection() {
    let catchUp = syncConnectionLoadSample(latencyMs: 1, syncLag: 250_000)
    XCTAssertFalse(catchUp.isPoor)
    XCTAssertFalse(catchUp.isHealthy)

    let slowTransport = syncConnectionLoadSample(latencyMs: 950, syncLag: 0)
    XCTAssertTrue(slowTransport.isPoor)
    XCTAssertFalse(slowTransport.isHealthy)

    let caughtUp = syncConnectionLoadSample(latencyMs: 1, syncLag: 0)
    XCTAssertFalse(caughtUp.isPoor)
    XCTAssertTrue(caughtUp.isHealthy)
  }

  @MainActor
  func testSyncAutomaticReconnectKeepsLastGoodLanAheadOfTailnet() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let profile = HostConnectionProfile(
      hostIdentity: "host-1",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-1",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "host-1",
      lastSuccessfulAddress: "192.168.1.8",
      savedAddressCandidates: ["192.168.1.8", "100.75.20.63"],
      discoveredLanAddresses: ["192.168.1.8"],
      tailscaleAddress: "100.75.20.63"
    )
    service.applyDiscoveredHostsForTesting([
      DiscoveredSyncHost(
        id: "bonjour-host",
        serviceName: "ADE Sync Mac 8787",
        hostName: "Mac Studio",
        hostIdentity: "host-1",
        port: 8787,
        addresses: ["192.168.1.8"],
        tailscaleAddress: nil,
        lastResolvedAt: "2026-04-23T00:00:00.000Z"
      ),
    ])

    XCTAssertEqual(
      service.automaticReconnectAddressesForTesting(profile),
      ["192.168.1.8", "100.75.20.63"]
    )
  }

  @MainActor
  func testSyncAutomaticReconnectKeepsLastGoodRouteOnCellular() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let profile = HostConnectionProfile(
      hostIdentity: "host-1",
      hostName: "Mac Studio",
      port: 8790,
      authKind: "paired",
      pairedDeviceId: "phone-1",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "host-1",
      lastSuccessfulAddress: "192.168.1.8",
      savedAddressCandidates: ["192.168.1.8", "100.75.20.63"],
      discoveredLanAddresses: ["192.168.1.8"],
      tailscaleAddress: "100.75.20.63"
    )
    service.setNetworkPathForTesting(
      usesWiFi: false,
      usesCellular: true,
      usesWiredEthernet: false
    )
    service.applyDiscoveredHostsForTesting([
      DiscoveredSyncHost(
        id: "bonjour-host",
        serviceName: "ADE Sync Mac 8800",
        hostName: "Mac Studio",
        hostIdentity: "host-1",
        port: 8800,
        addresses: ["192.168.1.8"],
        tailscaleAddress: "100.75.20.63",
        lastResolvedAt: "2026-04-23T00:00:00.000Z"
      ),
    ])

    XCTAssertEqual(
      service.automaticReconnectAddressesForTesting(profile),
      ["192.168.1.8", "100.75.20.63"]
    )
    XCTAssertLessThanOrEqual(
      syncConnectPortCandidates(
        primaryPort: profile.port,
        addresses: service.automaticReconnectAddressesForTesting(profile)
      ).count,
      9
    )
  }

  func testSyncConnectPortCandidatesDoNotScanBonjourHostnameFallbackWindow() {
    XCTAssertEqual(
      syncConnectPortCandidates(primaryPort: 8787, addresses: ["Aruls-Mac-Studio.local."]),
      [8787]
    )
    XCTAssertEqual(
      syncConnectPortCandidates(primaryPort: 8787, addresses: ["192.168.1.8"], allowFallbackSweep: false),
      [8787]
    )
    XCTAssertEqual(
      syncConnectPortCandidates(primaryPort: 8787, addresses: ["192.168.1.8"]).prefix(3),
      [8787, 8788, 8789]
    )
  }

  @MainActor
  func testSyncAuthFailureOnlyInvalidatesPairingWhenRejectionIsAttributedToPairedMachine() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    // Unattributed rejections (older host, or a stranger machine on a reused
    // address) must never destroy the saved pairing — on any route shape.
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(address: "192.168.1.8"))
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(address: "mac.local"))
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(address: "ade-sync"))
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(address: "macbook.tailnet.ts.net"))
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(address: "100.75.20.63"))

    // A rejection from a machine whose identity differs from the pairing is a
    // wrong-machine dial, not a revocation.
    XCTAssertFalse(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(
      address: "100.75.20.63",
      respondingHostIdentity: "some-other-machine",
      expectedHostIdentity: "host-1"
    ))

    // Only the paired machine itself rejecting this device may drop the
    // saved credentials — and then on every route shape, including LAN.
    XCTAssertTrue(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(
      address: "macbook.tailnet.ts.net",
      respondingHostIdentity: "host-1",
      expectedHostIdentity: "host-1"
    ))
    XCTAssertTrue(service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(
      address: "192.168.1.8",
      respondingHostIdentity: "host-1",
      expectedHostIdentity: "host-1"
    ))
  }

  /// The host grew codes after this phone shipped. Only the two that actually
  /// mean "the saved pairing is dead" may drop credentials; a machine that is
  /// merely out of date, whose account session moved, or that sends a code no
  /// build here has ever heard of, stays paired and retryable.
  @MainActor
  func testSyncOnlyPairingRejectionCodesInvalidateTheSavedPairing() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    func invalidates(_ code: String) -> Bool {
      service.shouldInvalidateSavedPairingAfterAuthFailureForTesting(
        address: "192.168.1.8",
        respondingHostIdentity: "host-1",
        expectedHostIdentity: "host-1",
        code: code
      )
    }

    // An older brain that never learned `repair_required` still rejects a
    // revoked device with a plain `auth_failed`, and that path must keep
    // working against new phone builds.
    XCTAssertTrue(invalidates("auth_failed"))
    XCTAssertTrue(invalidates("repair_required"))

    XCTAssertFalse(invalidates("host_update_required"))
    XCTAssertFalse(invalidates("account_not_signed_in"))
    XCTAssertFalse(invalidates("account_verification_failed"))
    XCTAssertFalse(invalidates("account_session_changed"))
    XCTAssertFalse(invalidates("invalid_hello"))
    XCTAssertFalse(invalidates("connection_attempt_superseded"))
    XCTAssertFalse(invalidates("a_code_from_a_future_host"))
  }

  func testSyncTailscaleIPv6RouteClassification() {
    XCTAssertTrue(syncIsTailscaleIPv6Address("fd7a:115c:a1e0::1234"))
    XCTAssertTrue(syncIsTailscaleRoute("ws://[fd7a:115c:a1e0:ab12::42]:8787"))
    XCTAssertFalse(syncIsTailscaleIPv6Address("fd00::1"))
    XCTAssertFalse(syncIsTailscaleIPv6Address("fe80::1"))
    XCTAssertFalse(syncIsTailscaleRoute("fd00::1"))
  }

  func testSyncTailnetSelfAddressRequiresTunnelInterface() {
    // Carrier CGNAT on the cellular interface must not read as "on Tailscale".
    XCTAssertFalse(syncHasTailnetSelfAddress([
      SyncNetworkInterfaceAddress(interfaceName: "pdp_ip0", address: "100.85.12.9"),
      SyncNetworkInterfaceAddress(interfaceName: "en0", address: "192.168.1.20"),
    ]))
    XCTAssertTrue(syncHasTailnetSelfAddress([
      SyncNetworkInterfaceAddress(interfaceName: "utun4", address: "100.85.12.9"),
    ]))
    XCTAssertTrue(syncHasTailnetSelfAddress([
      SyncNetworkInterfaceAddress(interfaceName: "utun2", address: "fd7a:115c:a1e0::4"),
    ]))
    // A non-Tailscale VPN tunnel is not a tailnet.
    XCTAssertFalse(syncHasTailnetSelfAddress([
      SyncNetworkInterfaceAddress(interfaceName: "utun1", address: "10.8.0.2"),
    ]))
  }

  func testSyncTailscaleOffHintGating() {
    func hint(
      transport: SyncTransportHealth,
      hasSavedMachine: Bool = true,
      tailnetRoute: Bool = true,
      phoneOnTailnet: Bool = false,
      nearby: Bool = false,
      hasRelayCandidate: Bool = false
    ) -> Bool {
      syncShouldShowTailscaleOffHint(
        transport: transport,
        hasSavedMachine: hasSavedMachine,
        savedMachineHasTailnetRoute: tailnetRoute,
        phoneHasTailnetInterface: phoneOnTailnet,
        machineDiscoveredNearby: nearby,
        hasRelayCandidate: hasRelayCandidate
      )
    }

    XCTAssertTrue(hint(transport: .connecting))
    XCTAssertTrue(hint(transport: .unreachable))
    XCTAssertTrue(hint(transport: .disconnected))
    XCTAssertFalse(hint(transport: .connected))
    XCTAssertFalse(hint(transport: .unreachable, hasSavedMachine: false))
    XCTAssertFalse(hint(transport: .unreachable, tailnetRoute: false))
    XCTAssertFalse(hint(transport: .unreachable, phoneOnTailnet: true))
    XCTAssertFalse(hint(transport: .unreachable, nearby: true))
    XCTAssertFalse(hint(transport: .unreachable, hasRelayCandidate: true))
  }

  @MainActor
  func testSyncAutomaticReconnectIgnoresGenericShortcutButKeepsLastGoodRoute() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let profile = HostConnectionProfile(
      hostIdentity: "host-1",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-1",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "host-1",
      lastSuccessfulAddress: "192.168.1.8",
      savedAddressCandidates: ["192.168.1.8", "100.75.20.63"],
      discoveredLanAddresses: ["192.168.1.8"],
      tailscaleAddress: "100.75.20.63"
    )
    service.applyDiscoveredHostsForTesting([
      DiscoveredSyncHost(
        id: "tailnet-ade-sync:8787",
        serviceName: "ADE Tailnet ade-sync",
        hostName: "ade-sync",
        hostIdentity: nil,
        port: 8787,
        addresses: [],
        tailscaleAddress: "ade-sync",
        // Use a fresh `lastResolvedAt` so the discovery row is not coalesced
        // away by the same-bucket dedup that other tests' static 2026-04-23
        // fixtures rely on. We need this row live in `discoveredHosts` to
        // exercise the shortcut-vs-saved-host matching logic this test
        // regresses against.
        lastResolvedAt: recentIso8601Fixture()
      ),
    ])

    XCTAssertEqual(
      service.automaticReconnectAddressesForTesting(profile),
      ["192.168.1.8", "100.75.20.63"]
    )
  }

  @MainActor
  func testSyncAutomaticReconnectRetriesLastGoodLanWithoutLiveDiscovery() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let profile = HostConnectionProfile(
      hostIdentity: "host-1",
      hostName: "Mac Studio",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-1",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "host-1",
      lastSuccessfulAddress: "192.168.1.8",
      savedAddressCandidates: ["192.168.1.8"],
      discoveredLanAddresses: ["192.168.1.8"],
      tailscaleAddress: nil
    )

    XCTAssertEqual(service.automaticReconnectAddressesForTesting(profile), ["192.168.1.8"])
  }

  func testSyncForegroundReconnectStartRequiresAutomaticRoute() {
    XCTAssertTrue(
      syncShouldPublishForegroundReconnectStarted(
        allowAutoReconnect: true,
        autoReconnectPausedByUser: false,
        hasToken: true,
        connectionState: .disconnected,
        automaticAddresses: ["100.75.20.63"]
      )
    )
    XCTAssertFalse(
      syncShouldPublishForegroundReconnectStarted(
        allowAutoReconnect: true,
        autoReconnectPausedByUser: false,
        hasToken: true,
        connectionState: .disconnected,
        automaticAddresses: []
      )
    )
    XCTAssertFalse(
      syncShouldPublishForegroundReconnectStarted(
        allowAutoReconnect: true,
        autoReconnectPausedByUser: false,
        hasToken: true,
        connectionState: .connected,
        automaticAddresses: ["100.75.20.63"]
      )
    )
  }

  // Account adoption used to walk [lan, tailnet, relay] strictly in order,
  // paying a socket open plus a 3s identity challenge per route. On cellular,
  // where no direct route can ever succeed, that is 10-20s of dead time before
  // relay is even dialed.
  func testAccountAdoptionRelayJoinsTheSameRaceAsDirectRoutes() {
    let plan = syncConnectionRaceCandidatePlan(rankedAttempts: [
      SyncConnectionEndpointAttempt(address: "192.168.1.40", port: 8787),
      SyncConnectionEndpointAttempt(address: "100.94.1.5", port: 8787),
      SyncConnectionEndpointAttempt(address: "wss://relay.ade.dev/connect/machine-key", port: 443),
    ])

    XCTAssertEqual(plan.count, 3)
    let relay = plan.first { syncConnectionRouteKind($0.endpoint.address) == .relay }
    XCTAssertNotNil(relay)
    // Scheduled inside the same race, not after the direct routes exhaust it.
    XCTAssertLessThanOrEqual(
      relay?.delayNanoseconds ?? .max,
      SyncConnectionRaceTiming.relayJoinDelayNanoseconds
        + SyncConnectionRaceTiming.candidateStaggerNanoseconds
    )
    XCTAssertLessThan(
      relay?.delayNanoseconds ?? .max,
      SyncConnectionRaceTiming.overallBudgetNanoseconds
    )
    XCTAssertTrue(plan.allSatisfy {
      $0.delayNanoseconds < SyncConnectionRaceTiming.overallBudgetNanoseconds
    })
  }

  // A host naming a cipher this build does not implement is a version gap, not
  // evidence the computer is an impostor: it must cost that route, not the attempt.
  func testUnsupportedAdoptionCipherFailsOneRouteRatherThanTheWholeAttempt() {
    let compatibility = AccountAdoptionRouteCompatibilityError(machineName: "Arul's Mac")
    XCTAssertFalse(syncAccountAdoptionFailureIsFatal(compatibility))
    XCTAssertTrue(
      compatibility.localizedDescription.contains("Update DAEX"),
      "the message must say what to do, not imply a security failure"
    )

    XCTAssertTrue(syncAccountAdoptionFailureIsFatal(
      AccountAdoptionIdentityVerificationError(machineName: "Arul's Mac")
    ))
    XCTAssertTrue(syncAccountAdoptionFailureIsFatal(AccountPairingAuthorizationChangedError()))
    XCTAssertTrue(syncAccountAdoptionFailureIsFatal(AccountPairingConnectionSupersededError()))
  }

  func testPairingSecretPersistsBeforeHelloAndCommitIsVersionNegotiated() async throws {
    var order: [String] = []
    try await syncPersistPairingBeforeHello(
      persist: { order.append("persist") },
      hello: { order.append("hello") }
    )

    XCTAssertEqual(order, ["persist", "hello"])
    XCTAssertFalse(syncPairingCommitRequired([:]))
    XCTAssertFalse(syncPairingCommitRequired([
      "rotation": ["pendingCommit": false]
    ]))
    XCTAssertTrue(syncPairingCommitRequired([
      "rotation": ["pendingCommit": true, "expiresInMs": 600_000]
    ]))
  }

  func testAutoReconnectPauseMigrationClearsFailureFalloutButKeepsAUserPause() {
    // Written by a build that latched on any failed attempt: no source, so it
    // is swept.
    XCTAssertFalse(syncAutoReconnectPausedAfterMigration(paused: true, pauseSource: nil))
    XCTAssertFalse(syncAutoReconnectPausedAfterMigration(paused: true, pauseSource: "  "))
    // An explicit user disconnect records its source and must survive.
    XCTAssertTrue(syncAutoReconnectPausedAfterMigration(paused: true, pauseSource: "user"))
    XCTAssertFalse(syncAutoReconnectPausedAfterMigration(paused: false, pauseSource: "user"))
  }

  @MainActor
  func testSyncDisconnectCancelsScheduledReconnectWork() {
    let pausedKey = "ade.sync.autoReconnectPausedByUser"
    UserDefaults.standard.removeObject(forKey: pausedKey)
    defer {
      UserDefaults.standard.removeObject(forKey: pausedKey)
    }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.scheduleNetworkPathReconnectForTesting(delayNanoseconds: 60_000_000_000)
    XCTAssertTrue(service.hasScheduledReconnectWorkForTesting())

    service.disconnect()

    XCTAssertFalse(service.hasScheduledReconnectWorkForTesting())
    XCTAssertEqual(service.connectionState, .disconnected)
    XCTAssertTrue(UserDefaults.standard.bool(forKey: pausedKey))
  }

  @MainActor
  func testAutomaticTransportFailureSchedulesRecoveryWithoutNavigation() {
    let pausedKey = "ade.sync.autoReconnectPausedByUser"
    let profileKey = "ade.sync.hostProfile"
    let profilesKey = "ade.sync.hostProfiles"
    UserDefaults.standard.removeObject(forKey: pausedKey)
    UserDefaults.standard.removeObject(forKey: profileKey)
    UserDefaults.standard.removeObject(forKey: profilesKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    let service = SyncService(database: database)
    let profile = HostConnectionProfile(
      hostIdentity: "recovery-test-host",
      hostName: "Recovery test Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "recovery-test-phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "recovery-test-host",
      lastSuccessfulAddress: "127.0.0.1",
      savedAddressCandidates: ["127.0.0.1"],
      discoveredLanAddresses: ["127.0.0.1"],
      tailscaleAddress: nil
    )
    service.configureReconnectProfileForTesting(profile, token: "recovery-test-token")
    defer {
      service.disconnect()
      service.clearReconnectProfileForTesting(profile)
      database.close()
      UserDefaults.standard.removeObject(forKey: pausedKey)
      UserDefaults.standard.removeObject(forKey: profileKey)
      UserDefaults.standard.removeObject(forKey: profilesKey)
    }

    service.simulateAutomaticTransportFailureForTesting(
      NSError(
        domain: NSURLErrorDomain,
        code: NSURLErrorNetworkConnectionLost,
        userInfo: [NSLocalizedDescriptionKey: "Connection lost"]
      )
    )

    XCTAssertEqual(service.connectionState, .connecting)
    XCTAssertTrue(service.hasScheduledReconnectWorkForTesting())
  }

  func testSyncMessageTooLongTransportFailureForcesErrorState() {
    let fatalError = NSError(
      domain: "ADE",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: "WebSocket message too long."]
    )
    let transientError = NSError(
      domain: "ADE",
      code: 2,
      userInfo: [NSLocalizedDescriptionKey: "The host stopped responding. Reconnecting now."]
    )

    XCTAssertEqual(syncConnectionStateAfterTransportFailure(error: fatalError, fallback: .connecting), .error)
    XCTAssertEqual(syncConnectionStateAfterTransportFailure(error: transientError, fallback: .connecting), .connecting)
  }

  func testSyncClientHeartbeatUsesTwoServerIntervalsAsSilenceFallback() {
    let fallbackInterval = syncClientHeartbeatIntervalNanoseconds(serverIntervalMs: 30_000)
    XCTAssertEqual(
      fallbackInterval,
      60_000_000_000
    )
    XCTAssertEqual(
      syncClientHeartbeatIntervalNanoseconds(serverIntervalMs: 4_000),
      10_000_000_000
    )
    XCTAssertEqual(
      syncClientHeartbeatIntervalNanoseconds(serverIntervalMs: 120_000),
      240_000_000_000
    )
    XCTAssertFalse(
      syncShouldSendClientHeartbeatFallback(
        now: 159,
        lastInboundMessageAt: 100,
        intervalNanoseconds: fallbackInterval
      )
    )
    XCTAssertTrue(
      syncShouldSendClientHeartbeatFallback(
        now: 160,
        lastInboundMessageAt: 100,
        intervalNanoseconds: fallbackInterval
      )
    )
    XCTAssertTrue(
      syncShouldSendClientHeartbeatFallback(
        now: 100,
        lastInboundMessageAt: nil,
        intervalNanoseconds: fallbackInterval
      )
    )
  }

  @MainActor
  func testSyncWebSocketAllowlistIncludesTrustedPlaintextAndSecureRoutes() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("100.117.237.95"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("ws://100.117.237.95:8787"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("wss://sync.ade.example"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("ade-sync"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("macbook.tailnet.ts.net"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("192.168.68.102"))
    XCTAssertTrue(service.syncCanAttemptPlaintextWebSocket("mac.local"))
    XCTAssertFalse(service.syncCanAttemptPlaintextWebSocket("8.8.8.8"))
    XCTAssertFalse(service.syncCanAttemptPlaintextWebSocket("example.com"))
    XCTAssertFalse(service.syncCanAttemptPlaintextWebSocket("https://example.com"))
  }

  func testAppTransportSecurityIncludesTailscaleCidrs() {
    let ats = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any]
    let domains = ats?["NSExceptionDomains"] as? [String: Any]

    XCTAssertNotNil(domains?["100.64.0.0/10"])
    XCTAssertNotNil(domains?["fd7a:115c:a1e0::/48"])
    XCTAssertNil(ats?["NSAllowsArbitraryLoads"])
  }

  @MainActor
  func testSyncSuppressesAnonymousTailnetShortcutWhenIdentifiedHostHasTailnetRoute() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let identified = DiscoveredSyncHost(
      id: "bonjour-host",
      serviceName: "ADE Sync Mac 8787",
      hostName: "Mac",
      hostIdentity: "host-1",
      port: 8787,
      addresses: ["192.168.1.8"],
      tailscaleAddress: "100.100.12.4",
      lastResolvedAt: "2026-04-23T00:00:00.000Z"
    )
    let anonymousTailnet = DiscoveredSyncHost(
      id: "tailnet-ade-sync:8787",
      serviceName: "ADE Tailnet ade-sync",
      hostName: "ade-sync",
      hostIdentity: nil,
      port: 8787,
      addresses: [],
      tailscaleAddress: "ade-sync",
      lastResolvedAt: "2026-04-23T00:00:01.000Z"
    )

    service.applyDiscoveredHostsForTesting([identified, anonymousTailnet])

    XCTAssertEqual(service.discoveredHosts.count, 1)
    XCTAssertEqual(service.discoveredHosts.first?.hostIdentity, "host-1")
  }

  @MainActor
  func testSyncKeepsAnonymousTailnetShortcutWithoutIdentifiedTailnetHost() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let anonymousTailnet = DiscoveredSyncHost(
      id: "tailnet-ade-sync:8787",
      serviceName: "ADE Tailnet ade-sync",
      hostName: "ade-sync",
      hostIdentity: nil,
      port: 8787,
      addresses: [],
      tailscaleAddress: "ade-sync",
      lastResolvedAt: "2026-04-23T00:00:01.000Z"
    )

    service.applyDiscoveredHostsForTesting([anonymousTailnet])

    XCTAssertEqual(service.discoveredHosts.count, 1)
    XCTAssertEqual(service.discoveredHosts.first?.hostName, "ade-sync")
  }

  func testSyncBonjourTimingMatchesReliabilityRequirements() {
    XCTAssertEqual(SyncBonjourTiming.searchRetryNanoseconds, 2_000_000_000)
    XCTAssertEqual(SyncBonjourTiming.resolveRetryNanoseconds, 2_000_000_000)
    XCTAssertEqual(SyncBonjourTiming.periodicRestartNanoseconds, 30_000_000_000)
    XCTAssertEqual(SyncBonjourTiming.resolveTimeout, 10)
  }

  func testAgentChatEventEnvelopeDecodesRichEventPayloads() throws {
    let completionJSON = """
    {
      "sessionId": "session-1",
      "timestamp": "2026-03-17T00:00:00.000Z",
      "sequence": 12,
      "provenance": {
        "messageId": "msg-1",
        "threadId": "thread-1",
        "role": "agent",
        "laneId": "lane-1"
      },
      "event": {
        "type": "completion_report",
        "report": {
          "timestamp": "2026-03-17T00:00:00.000Z",
          "summary": "Work completed",
          "status": "completed",
          "artifacts": [
            {
              "type": "file",
              "description": "Updated the transcript",
              "reference": "docs/transcript.md"
            }
          ]
        }
      }
    }
    """

    let completionEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(completionJSON.utf8))
    XCTAssertEqual(completionEnvelope.sessionId, "session-1")
    XCTAssertEqual(completionEnvelope.sequence, 12)
    XCTAssertEqual(completionEnvelope.provenance?.messageId, "msg-1")
    guard case .completionReport(let report, _) = completionEnvelope.event else {
      return XCTFail("Expected completion report event.")
    }
    XCTAssertEqual(report.summary, "Work completed")
    XCTAssertEqual(report.artifacts?.first?.reference, "docs/transcript.md")

    let noticeJSON = """
    {
      "sessionId": "session-2",
      "timestamp": "2026-03-17T00:01:00.000Z",
      "event": {
        "type": "system_notice",
        "noticeKind": "rate_limit",
        "message": "Slow down",
        "detail": {
          "summary": "Retry later",
          "metrics": [
            { "label": "Remaining", "value": "2" }
          ]
        }
      }
    }
    """

    let noticeEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(noticeJSON.utf8))
    guard case .systemNotice(let noticeKind, let message, let detail, _, _) = noticeEnvelope.event else {
      return XCTFail("Expected system notice event.")
    }
    XCTAssertEqual(noticeKind, .rateLimit)
    XCTAssertEqual(message, "Slow down")
    guard case .object(let detailObject) = detail else {
      return XCTFail("Expected system notice detail object.")
    }
    XCTAssertEqual(detailObject["summary"], .string("Retry later"))

    let errorJSON = """
    {
      "sessionId": "session-error",
      "timestamp": "2026-03-17T00:01:30.000Z",
      "event": {
        "type": "error",
        "message": "Cursor SDK stream failed.",
        "detail": "Cursor request ID: req-cursor-1",
        "errorInfo": { "category": "network", "provider": "Cursor" },
        "turnId": "turn-error"
      }
    }
    """

    let errorEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(errorJSON.utf8))
    guard case .error(let errorMessage, let errorDetail, let errorTurnId, _, let errorInfo) = errorEnvelope.event else {
      return XCTFail("Expected error event.")
    }
    XCTAssertEqual(errorMessage, "Cursor SDK stream failed.")
    XCTAssertEqual(errorDetail, "Cursor request ID: req-cursor-1")
    XCTAssertEqual(errorTurnId, "turn-error")
    guard case .object(let errorInfoObject) = errorInfo else {
      return XCTFail("Expected error info object.")
    }
    XCTAssertEqual(errorInfoObject["category"], .string("network"))

    let userMessageJSON = """
    {
      "sessionId": "session-3",
      "timestamp": "2026-03-17T00:02:00.000Z",
      "event": {
        "type": "user_message",
        "text": "INTERNAL_RUNTIME_PROMPT",
        "displayText": "ADE coordinator tick: review agent state and route the next action.",
        "turnId": "turn-1"
      }
    }
    """

    let userMessageEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(userMessageJSON.utf8))
    guard case .userMessage(let userText, _, let userTurnId, _, _, _) = userMessageEnvelope.event else {
      return XCTFail("Expected user message event.")
    }
    XCTAssertEqual(userText, "ADE coordinator tick: review agent state and route the next action.")
    XCTAssertEqual(userTurnId, "turn-1")

    let spawnCompletionJSON = """
    {
      "sessionId": "session-parent",
      "timestamp": "2026-08-01T00:00:00.000Z",
      "event": {
        "type": "user_message",
        "text": "Your subagent finished a turn",
        "metadata": {
          "spawnCompletion": {
            "childSessionId": "session-child",
            "childTitle": "Review tests",
            "spawnKind": "subagent",
            "childTurnId": "child-turn-2",
            "status": "completed",
            "summary": "Tests pass."
          }
        }
      }
    }
    """
    let spawnCompletionEnvelope = try JSONDecoder().decode(
      AgentChatEventEnvelope.self,
      from: Data(spawnCompletionJSON.utf8)
    )
    guard case .subagentResult(
      let taskId,
      let agentId,
      _, _, _,
      let status,
      let summary,
      _, let label, _, _,
      let completionTurnId,
      _, _
    ) = spawnCompletionEnvelope.event else {
      return XCTFail("Expected typed subagent completion event.")
    }
    XCTAssertEqual(taskId, "chat:session-child")
    XCTAssertEqual(agentId, "session-child")
    XCTAssertEqual(status, .completed)
    XCTAssertEqual(summary, "Tests pass.")
    XCTAssertEqual(label, "Review tests")
    XCTAssertEqual(completionTurnId, "child-turn-2")

    let peerStartedJSON = """
    {
      "sessionId": "session-parent",
      "timestamp": "2026-08-01T00:01:00.000Z",
      "event": {
        "type": "subagent_started",
        "taskId": "chat:session-peer",
        "agentId": "session-peer",
        "description": "Fire-and-forget review",
        "spawnKind": "peer"
      }
    }
    """
    let peerStartedEnvelope = try JSONDecoder().decode(
      AgentChatEventEnvelope.self,
      from: Data(peerStartedJSON.utf8)
    )
    XCTAssertEqual(peerStartedEnvelope.subagentSpawnKind, .peer)
    let peerSnapshots = buildWorkSubagentSnapshots(from: makeWorkChatTranscript(from: [peerStartedEnvelope]))
    XCTAssertEqual(peerSnapshots.first?.spawnKind, .peer)

    let resolvedJSON = """
    {
      "sessionId": "session-3",
      "timestamp": "2026-03-17T00:02:00.000Z",
      "event": {
        "type": "pending_input_resolved",
        "itemId": "approval-1",
        "resolution": "accepted",
        "turnId": "turn-1",
        "answers": {"answer": "Take the safe path."}
      }
    }
    """

    let resolvedEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(resolvedJSON.utf8))
    guard case .pendingInputResolved(let itemId, let resolution, let turnId) = resolvedEnvelope.event else {
      return XCTFail("Expected pending input resolution event.")
    }
    XCTAssertEqual(itemId, "approval-1")
    XCTAssertEqual(resolution, "accepted")
    XCTAssertEqual(turnId, "turn-1")
  }

  func testSystemNoticeDecodesSeverityKindsAndFallsBackForUnknown() throws {
    // The host emits noticeKind "warning"/"error"/"config"; the phone must decode
    // them rather than throw. Unknown future kinds fall back to `.info`.
    for (raw, expected): (String, AgentChatNoticeKind) in [
      ("warning", .warning),
      ("error", .error),
      ("config", .config),
      ("some_future_kind", .info),
    ] {
      let json = """
      {
        "sessionId": "s",
        "timestamp": "2026-03-17T00:00:00.000Z",
        "event": { "type": "system_notice", "noticeKind": "\(raw)", "message": "m" }
      }
      """
      let envelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(json.utf8))
      guard case .systemNotice(let kind, _, _, _, _) = envelope.event else {
        return XCTFail("Expected system notice for raw kind \(raw).")
      }
      XCTAssertEqual(kind, expected, "noticeKind \(raw) should decode to \(expected)")
    }
  }

  func testSystemNoticeWithStringDetailDecodesInsteadOfBeingDropped() throws {
    // Regression: the host declares `detail?: string | AgentChatNoticeDetail`,
    // and every `provider_health` notice carries a plain string — Codex retry
    // notices, and now the OpenCode provider-retry and context-overflow notices.
    // The decoder probed `detail` for a spawn completion with a hard `try`, so a
    // string raised `typeMismatch`. A thrown event is dropped whole
    // (`ADELossyArray` skips it, `syncDecodeChatEventEnvelope` returns nil), so
    // the notice never reached the transcript even though `provider_health` is a
    // fully supported kind.
    let json = """
    {
      "sessionId": "chat-1",
      "timestamp": "2026-03-17T00:00:00.000Z",
      "event": {
        "type": "system_notice",
        "noticeKind": "provider_health",
        "severity": "warning",
        "message": "OpenCode hit a provider error and is retrying automatically (attempt 2).",
        "detail": "The provider request failed. Retrying in 4s.",
        "turnId": "turn-1"
      }
    }
    """
    let envelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(json.utf8))
    guard case .systemNotice(let kind, let message, let detail, let turnId, _) = envelope.event else {
      return XCTFail("Expected a system notice for a string detail.")
    }
    XCTAssertEqual(kind, .providerHealth)
    XCTAssertEqual(message, "OpenCode hit a provider error and is retrying automatically (attempt 2).")
    XCTAssertEqual(detail, .string("The provider request failed. Retrying in 4s."))
    XCTAssertEqual(turnId, "turn-1")

    // The lenient probe must not cost the spawn-completion routing it guards.
    let spawnJSON = """
    {
      "sessionId": "chat-1",
      "timestamp": "2026-03-17T00:00:01.000Z",
      "event": {
        "type": "system_notice",
        "noticeKind": "info",
        "message": "Subagent finished",
        "detail": {
          "spawnCompletion": {
            "childSessionId": "child-1",
            "childTitle": "Child",
            "spawnKind": "subagent",
            "status": "completed"
          }
        }
      }
    }
    """
    let spawnEnvelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(spawnJSON.utf8))
    guard case .subagentResult(_, let agentId, _, _, _, let status, _, _, _, _, _, _, _, _) = spawnEnvelope.event else {
      return XCTFail("Expected an object detail to still route to a subagent result.")
    }
    XCTAssertEqual(agentId, "child-1")
    XCTAssertEqual(status, .completed)
  }

  func testChatEventHistorySnapshotSurvivesWarningNoticeAlongsidePlanApproval() throws {
    // Regression: a single `system_notice` with an out-of-enum noticeKind used to
    // throw during the strict `[AgentChatEventEnvelope]` array decode, discarding
    // the whole snapshot — including the pending plan-approval — and stranding the
    // phone on "Waiting for prompt details from the machine."
    let json = """
    {
      "sessionId": "chat-1",
      "events": [
        {
          "sessionId": "chat-1",
          "timestamp": "2026-03-25T00:00:00.000Z",
          "sequence": 1,
          "event": { "type": "system_notice", "noticeKind": "warning", "message": "heads up" }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-03-25T00:00:01.000Z",
          "sequence": 2,
          "event": {
            "type": "approval_request",
            "itemId": "plan-1",
            "kind": "tool_call",
            "description": "Plan ready",
            "turnId": "turn-1",
            "detail": {
              "request": {
                "kind": "plan_approval",
                "source": "codex",
                "title": "Plan Ready for Review",
                "questions": [
                  { "id": "plan_decision", "question": "## Plan\\n1. Ship it." }
                ]
              }
            }
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-03-25T00:00:02.000Z",
          "sequence": 3,
          "event": { "type": "done", "turnId": "turn-1", "status": "completed" }
        }
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.events.count, 3, "No event should be dropped by the array decode.")

    let transcript = makeWorkChatTranscript(from: snapshot.events)
    let pendingInputs = derivePendingWorkInputs(from: transcript)
    guard case .planApproval = pendingInputs.first else {
      return XCTFail("Expected the plan approval to survive the completed turn.")
    }
  }

  /// Hosts now stamp `requestKind` on `approval_request` so the PUSH publisher
  /// can tell "the agent asked you something" from "the agent wants
  /// permission" — `kind` only describes the shape of the thing being
  /// confirmed. The phone reads it too now — `agentChatApprovalDetail` prefers
  /// it over `detail.request.kind`, mirroring `approvalRequestKind()` on
  /// desktop — but the two agree on every payload the current host sends, which
  /// is what this test pins.
  ///
  /// This pins both halves of the compatibility matrix in one pass. An
  /// agreeing `requestKind` must change nothing (and must never be mistaken for
  /// the event's own `kind`, which describes the SHAPE being confirmed), and
  /// its ABSENCE — every host older than this one — must keep classifying
  /// exactly as before. Disagreement is the interesting case, and it is pinned
  /// separately by `ApprovalRequestKindPrecedenceTests`.
  func testAgreeingOrAbsentRequestKindLeavesApprovalClassificationUnchanged() throws {
    let json = """
    {
      "sessionId": "chat-1",
      "events": [
        {
          "sessionId": "chat-1",
          "timestamp": "2026-08-25T00:00:00.000Z",
          "sequence": 1,
          "event": {
            "type": "approval_request",
            "itemId": "ask-1",
            "kind": "tool_call",
            "requestKind": "question",
            "description": "Which database?",
            "turnId": "turn-1",
            "detail": {
              "request": {
                "kind": "question",
                "source": "claude",
                "title": "Question from Claude",
                "questions": [
                  { "id": "db", "question": "Which database?" }
                ]
              }
            }
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-08-25T00:00:01.000Z",
          "sequence": 2,
          "event": {
            "type": "approval_request",
            "itemId": "gate-1",
            "kind": "tool_call",
            "description": "Run the migration?",
            "turnId": "turn-1"
          }
        }
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.events.count, 2, "An unrecognised key must not fail the event decode.")
    guard case .approvalRequest(let itemId, _, let kind, _, _, _) = snapshot.events[0].event else {
      return XCTFail("Expected the requestKind-bearing event to decode as an approval_request.")
    }
    XCTAssertEqual(itemId, "ask-1")
    XCTAssertEqual(kind, .toolCall, "requestKind must not be mistaken for the event's own kind.")

    let pendingInputs = derivePendingWorkInputs(from: makeWorkChatTranscript(from: snapshot.events))
    XCTAssertEqual(pendingInputs.count, 2)
    guard let asked = pendingInputs.first(where: { $0.itemId == "ask-1" }),
          case .question(let question) = asked else {
      return XCTFail("A question gate must render the answer composer, not Approve/Deny.")
    }
    XCTAssertEqual(question.questions.first?.question, "Which database?")
    guard let gate = pendingInputs.first(where: { $0.itemId == "gate-1" }),
          case .approval = gate else {
      return XCTFail("An approval with no requestKind must stay an approval — that is what older hosts meant.")
    }
  }

  func testChatEventHistorySnapshotToleratesUnknownEventBetweenKnownEvents() throws {
    let json = """
    {
      "sessionId": "chat-1",
      "events": [
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-16T00:00:00.000Z",
          "sequence": 1,
          "event": {
            "type": "text",
            "text": "Before",
            "messageId": "message-1",
            "futureOptionalField": "ignored"
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-16T00:00:01.000Z",
          "sequence": 2,
          "event": { "type": "zz_future_event", "foo": 1 }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-16T00:00:02.000Z",
          "sequence": 3,
          "event": {
            "type": "done",
            "turnId": "turn-1",
            "status": "completed",
            "futureOptionalField": { "enabled": true }
          }
        }
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))

    XCTAssertEqual(snapshot.events.count, 3)
    guard case .text(let text, _, _, _, _, _) = snapshot.events[0].event else {
      return XCTFail("Expected the known text event before the unknown event to survive.")
    }
    XCTAssertEqual(text, "Before")
    guard case .unknown(let type) = snapshot.events[1].event else {
      return XCTFail("Expected the future event to decode as an inert unknown event.")
    }
    XCTAssertEqual(type, "zz_future_event")
    guard case .done(let turnId, let status, _, _, _, _, _) = snapshot.events[2].event else {
      return XCTFail("Expected the known done event after the unknown event to survive.")
    }
    XCTAssertEqual(turnId, "turn-1")
    XCTAssertEqual(status, .completed)
  }

  func testAgentChatEventEnvelopeDecodesModelHandoff() throws {
    let json = """
    {
      "sessionId": "session-handoff",
      "timestamp": "2026-09-01T00:00:00.000Z",
      "sequence": 8,
      "event": {
        "type": "model_handoff",
        "fromProvider": "codex",
        "toProvider": "claude",
        "fromModelId": "openai/gpt-5.4",
        "toModelId": "anthropic/claude-sonnet-5",
        "turnId": "turn-handoff"
      }
    }
    """

    let envelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(json.utf8))
    guard case .modelHandoff(let fromProvider, let toProvider, let fromModelId, let toModelId, let turnId) = envelope.event else {
      return XCTFail("Expected model_handoff event.")
    }
    XCTAssertEqual(fromProvider, "codex")
    XCTAssertEqual(toProvider, "claude")
    XCTAssertEqual(fromModelId, "openai/gpt-5.4")
    XCTAssertEqual(toModelId, "anthropic/claude-sonnet-5")
    XCTAssertEqual(turnId, "turn-handoff")

    let liveEvent = makeWorkChatEvent(from: envelope.event)
    guard case .systemNotice(let kind, let message, let detail, let noticeTurnId, _) = liveEvent else {
      return XCTFail("Expected model_handoff to map to a handoff notice.")
    }
    XCTAssertEqual(kind, AgentChatNoticeKind.modelHandoff.rawValue)
    XCTAssertEqual(message, "Model handoff · Codex → Claude")
    XCTAssertEqual(noticeTurnId, "turn-handoff")
    XCTAssertEqual(workModelHandoffProviders(fromDetail: detail)?.from, "codex")
    XCTAssertEqual(workModelHandoffProviders(fromDetail: detail)?.to, "claude")

    // The divider is drawn from the card, so the card — not the notice text —
    // is the contract: a dedicated kind plus the provider pair in `metadata`.
    // Build the live envelope from the parsed transcript one so the event is
    // the only thing that differs between the two paths.
    let parsed = try XCTUnwrap(parseWorkChatTranscript(json).first)
    let liveCard = try XCTUnwrap(buildWorkEventCards(from: [
      WorkChatEnvelope(
        sessionId: parsed.sessionId,
        timestamp: parsed.timestamp,
        sequence: parsed.sequence,
        event: liveEvent
      )
    ]).first)
    XCTAssertEqual(liveCard.kind, "modelHandoff")
    XCTAssertEqual(liveCard.metadata, ["codex", "claude"])
    XCTAssertEqual(liveCard.title, "Model handoff · Codex → Claude")

    // A replayed transcript has to land on the identical shape; the live and
    // transcript paths are separate decoders.
    XCTAssertEqual(buildWorkEventCards(from: [parsed]), [liveCard])
  }

  func testAgentChatEventEnvelopeDecodesTokenUsageEvent() throws {
    let json = """
    {
      "sessionId": "session-usage",
      "timestamp": "2026-03-17T00:00:00.000Z",
      "sequence": 14,
      "event": {
        "type": "tokens",
        "turnId": "turn-usage",
        "itemId": "tokens-1",
        "inputTokens": 169600,
        "outputTokens": 701,
        "cacheReadTokens": 168300,
        "cacheWriteTokens": 1200,
        "contextWindow": 258400
      }
    }
    """

    let envelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(json.utf8))

    guard case .tokens(let turnId, let itemId, let inputTokens, let outputTokens, let cacheReadTokens, let cacheWriteTokens, let contextWindow) = envelope.event else {
      return XCTFail("Expected tokens event.")
    }
    XCTAssertEqual(turnId, "turn-usage")
    XCTAssertEqual(itemId, "tokens-1")
    XCTAssertEqual(inputTokens, 169600)
    XCTAssertEqual(outputTokens, 701)
    XCTAssertEqual(cacheReadTokens, 168300)
    XCTAssertEqual(cacheWriteTokens, 1200)
    XCTAssertEqual(contextWindow, 258400)
  }

  func testAgentChatParityEventsDecodeAndMapToMobileSurfaces() throws {
    let json = """
    {
      "sessionId": "session-parity",
      "capturedAt": "2026-07-16T12:00:00.000Z",
      "events": [
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:00.000Z","sequence":1,"event":{"type":"conversation_reset","newConversationId":"conversation-2"}},
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:01.000Z","sequence":2,"event":{"type":"interrupt_receipt","stillQueuedUuids":["queued-1","queued-2"],"known":[{"uuid":"queued-1","preview":"First"}]}},
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:02.000Z","sequence":3,"event":{"type":"command_lifecycle","commandUuid":"command-1","status":"discarded","preview":"Run the old request","steerId":"steer-1","turnId":"turn-1"}},
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:03.000Z","sequence":4,"event":{"type":"claude_goal_updated","turnId":"turn-1","goal":{"condition":"All tests pass","iterations":3,"setAt":100,"tokensAtStart":200,"lastReason":"One failure left","updatedAt":300}}},
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:04.000Z","sequence":5,"event":{"type":"claude_goal_cleared","turnId":"turn-1"}},
        {"sessionId":"session-parity","timestamp":"2026-07-16T12:00:05.000Z","sequence":6,"event":{"type":"done","turnId":"turn-1","status":"failed","terminalReason":"prompt_too_long"}}
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.events.count, 6)

    guard case .conversationReset(let conversationId) = snapshot.events[0].event else {
      return XCTFail("Expected conversation reset.")
    }
    XCTAssertEqual(conversationId, "conversation-2")

    guard case .interruptReceipt(let stillQueued, _) = snapshot.events[1].event else {
      return XCTFail("Expected interrupt receipt.")
    }
    XCTAssertEqual(stillQueued, ["queued-1", "queued-2"])

    guard case .commandLifecycle(let commandUuid, let status, let preview, let steerId, _) = snapshot.events[2].event else {
      return XCTFail("Expected command lifecycle event.")
    }
    XCTAssertEqual(commandUuid, "command-1")
    XCTAssertEqual(status, "discarded")
    XCTAssertEqual(preview, "Run the old request")
    XCTAssertEqual(steerId, "steer-1")

    guard case .claudeGoalUpdated(let goal, let turnId) = snapshot.events[3].event else {
      return XCTFail("Expected Claude goal update.")
    }
    XCTAssertEqual(goal.condition, "All tests pass")
    XCTAssertEqual(goal.iterations, 3)
    XCTAssertEqual(goal.lastReason, "One failure left")
    XCTAssertEqual(turnId, "turn-1")

    guard case .done(_, _, _, _, _, _, let terminalReason) = snapshot.events[5].event else {
      return XCTFail("Expected terminal done event.")
    }
    XCTAssertEqual(terminalReason, "prompt_too_long")

    let transcript = makeWorkChatTranscript(from: snapshot.events)
    let cards = buildWorkEventCards(from: transcript)
    XCTAssertEqual(cards.map(\.kind), ["conversationReset", "notice", "notice"])
    XCTAssertEqual(cards.last?.body, "Queued message discarded: Run the old request")
    XCTAssertNil(workClaudeGoal(snapshot: nil, transcript: transcript))
  }

  func testQueueRecoveryEventsDecodeAcrossTypedAndFallbackTranscriptPaths() throws {
    let typedJSON = """
    {
      "sessionId": "session-recovery",
      "timestamp": "2026-07-16T12:00:00.000Z",
      "sequence": 1,
      "event": {
        "type": "queue_recovery",
        "recoveryId": "recovery-1",
        "state": "available",
        "messageCount": 2,
        "expiresAt": "2026-07-16T12:00:08.000Z",
        "stopMode": "stop_and_clear"
      }
    }
    """
    let envelope = try JSONDecoder().decode(
      AgentChatEventEnvelope.self,
      from: Data(typedJSON.utf8)
    )
    let typedTranscript = makeWorkChatTranscript(from: [envelope])
    let typedRecovery = try XCTUnwrap(workAvailableQueueRecovery(from: typedTranscript))
    XCTAssertEqual(typedRecovery.recoveryId, "recovery-1")
    XCTAssertEqual(typedRecovery.messageCount, 2)
    XCTAssertEqual(typedRecovery.expiresAt, "2026-07-16T12:00:08.000Z")
    XCTAssertTrue(buildWorkEventCards(from: typedTranscript).isEmpty)

    let fallbackTranscript = parseWorkChatTranscript("""
    {"sessionId":"session-recovery","timestamp":"2026-07-16T12:00:00.000Z","sequence":1,"event":{"type":"queue_recovery","recoveryId":"recovery-1","state":"available","messageCount":2,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear"}}
    """)
    XCTAssertEqual(
      workAvailableQueueRecovery(from: fallbackTranscript),
      WorkQueueRecoveryModel(
        recoveryId: "recovery-1",
        messageCount: 2,
        expiresAt: "2026-07-16T12:00:08.000Z"
      )
    )

    let settledFallbackTranscript = parseWorkChatTranscript("""
    {"sessionId":"session-recovery","timestamp":"2026-07-16T12:00:00.000Z","sequence":1,"event":{"type":"queue_recovery","recoveryId":"recovery-1","state":"available","messageCount":2,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear"}}
    {"sessionId":"session-recovery","timestamp":"2026-07-16T12:00:02.000Z","sequence":2,"event":{"type":"queue_recovery","recoveryId":"recovery-1","state":"restored","messageCount":2,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear"}}
    """)
    XCTAssertNil(workAvailableQueueRecovery(from: settledFallbackTranscript))

    // A restore puts the cancelled steers back on the queue, on both paths.
    let restoreLines = [
      #"{"sessionId":"session-recovery","timestamp":"2026-07-16T11:59:58.000Z","sequence":1,"event":{"type":"user_message","text":"run the tests","turnId":"turn-1","steerId":"steer-1","deliveryState":"queued","attachments":[{"path":"/tmp/a.png","type":"image"}]}}"#,
      #"{"sessionId":"session-recovery","timestamp":"2026-07-16T11:59:59.000Z","sequence":2,"event":{"type":"system_notice","noticeKind":"info","message":"Queued message cancelled.","turnId":"turn-1","steerId":"steer-1"}}"#,
      #"{"sessionId":"session-recovery","timestamp":"2026-07-16T12:00:00.000Z","sequence":3,"event":{"type":"queue_recovery","recoveryId":"recovery-1","state":"available","messageCount":1,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear"}}"#,
      #"{"sessionId":"session-recovery","timestamp":"2026-07-16T12:00:02.000Z","sequence":4,"event":{"type":"queue_recovery","recoveryId":"recovery-1","state":"restored","messageCount":1,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear","restoredSteers":[{"steerId":"steer-1","text":"run the tests","attachments":[{"path":"/tmp/a.png","type":"image"}]}]}}"#,
    ]
    let typedRestore = makeWorkChatTranscript(from: try restoreLines.map {
      try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data($0.utf8))
    })
    let fallbackRestore = parseWorkChatTranscript(restoreLines.joined(separator: "\n"))
    for restored in [typedRestore, fallbackRestore] {
      XCTAssertEqual(restored.count, 4)
      let steers = derivePendingWorkSteers(from: restored)
      XCTAssertEqual(steers.map(\.id), ["steer-1"])
      XCTAssertEqual(steers.first?.text, "run the tests")
      XCTAssertEqual(steers.first?.attachments, [AgentChatFileRef(path: "/tmp/a.png", type: "image")])
      XCTAssertEqual(pruneResolvedQueuedSteerEnvelopes(restored).count, 4)
      XCTAssertNil(workAvailableQueueRecovery(from: restored))
    }

    // Two identical restored prompts: the one sent as a fresh turn (an id'd
    // "delivering" notice, then a user row with no steer id) settles only itself.
    let twinLines = [
      #"{"sessionId":"s","timestamp":"2026-07-16T12:00:02.000Z","sequence":1,"event":{"type":"queue_recovery","recoveryId":"r","state":"restored","messageCount":2,"expiresAt":"2026-07-16T12:00:08.000Z","stopMode":"stop_and_clear","restoredSteers":[{"steerId":"steer-1","text":"again"},{"steerId":"steer-2","text":"again"}]}}"#,
      #"{"sessionId":"s","timestamp":"2026-07-16T12:00:03.000Z","sequence":2,"event":{"type":"system_notice","noticeKind":"info","message":"Delivering queued message.","turnId":"turn-2","steerId":"steer-1"}}"#,
      #"{"sessionId":"s","timestamp":"2026-07-16T12:00:04.000Z","sequence":3,"event":{"type":"user_message","text":"again","turnId":"turn-2","deliveryState":"delivered"}}"#,
    ]
    let twins = parseWorkChatTranscript(twinLines.joined(separator: "\n"))
    XCTAssertEqual(derivePendingWorkSteers(from: twins).map(\.id), ["steer-2"])
    // The same delivery when the user row does carry the steer id.
    var idTwinLines = twinLines
    idTwinLines[2] = #"{"sessionId":"s","timestamp":"2026-07-16T12:00:04.000Z","sequence":3,"event":{"type":"user_message","text":"again","turnId":"turn-2","steerId":"steer-1","deliveryState":"delivered"}}"#
    let idTwins = parseWorkChatTranscript(idTwinLines.joined(separator: "\n"))
    XCTAssertEqual(derivePendingWorkSteers(from: idTwins).map(\.id), ["steer-2"])
  }

  @MainActor
  func testChatSubscriptionStateSurvivesDisconnectAndReplaysPayloads() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try await service.subscribeToChatEvents(sessionId: "session-1")
    try await service.subscribeToChatEvents(sessionId: "session-2")
    let subscriptionRevision = service.localStateRevision

    try await service.subscribeToChatEvents(sessionId: "session-1")
    XCTAssertEqual(service.localStateRevision, subscriptionRevision)

    try await service.subscribeToChatEvents(sessionId: "session-1", requestSnapshot: true)
    XCTAssertEqual(service.localStateRevision, subscriptionRevision)

    XCTAssertEqual(service.subscribedChatSessionIds, Set(["session-1", "session-2"]))
    XCTAssertEqual(service.chatSubscriptionPayloads().compactMap { $0["sessionId"] as? String }.sorted(), ["session-1", "session-2"])
    XCTAssertEqual(service.chatSubscriptionPayloads().compactMap { $0["maxBytes"] as? Int }, [262_144, 262_144])

    service.disconnect(clearCredentials: false)

    XCTAssertEqual(service.subscribedChatSessionIds, Set(["session-1", "session-2"]))
    XCTAssertEqual(service.chatSubscriptionPayloads().compactMap { $0["sessionId"] as? String }.sorted(), ["session-1", "session-2"])

    try await service.unsubscribeFromChatEvents(sessionId: "session-1")
    XCTAssertEqual(service.subscribedChatSessionIds, Set(["session-2"]))

    let unsubscribedRevision = service.localStateRevision
    try await service.unsubscribeFromChatEvents(sessionId: "session-1")
    XCTAssertEqual(service.localStateRevision, unsubscribedRevision)
  }

  @MainActor
  func testSubscribedChatHistoryPagingStaysGatedForLegacyHosts() async throws {
    let legacyService = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try legacyService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-legacy",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "chatStreaming": ["enabled": true],
      ],
    ])
    legacyService.configureConnectedTransportForTesting()
    legacyService.beginOutboundEnvelopeCaptureForTesting()
    defer { legacyService.endOutboundEnvelopeCaptureForTesting() }

    _ = try await legacyService.subscribeToChatEvents(sessionId: "chat-legacy")
    XCTAssertFalse(legacyService.supportsSubscribedChatHistory(sessionId: "chat-legacy"))
    XCTAssertEqual(
      legacyService.capturedOutboundEnvelopeCountForTesting(type: "chat_subscribe"),
      1
    )

    let modernService = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try modernService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-modern",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "chatStreaming": ["enabled": true],
        "chatHistoryPaging": ["enabled": true],
      ],
    ])
    modernService.configureConnectedTransportForTesting()
    modernService.beginOutboundEnvelopeCaptureForTesting()
    defer { modernService.endOutboundEnvelopeCaptureForTesting() }

    XCTAssertFalse(modernService.supportsSubscribedChatHistory(sessionId: "chat-modern"))
    _ = try await modernService.subscribeToChatEvents(sessionId: "chat-modern")
    XCTAssertTrue(modernService.supportsSubscribedChatHistory(sessionId: "chat-modern"))
    XCTAssertEqual(
      modernService.capturedOutboundEnvelopeCountForTesting(type: "chat_subscribe"),
      1
    )
  }

  @MainActor
  func testReopeningChatAfterWarmEvictionResubscribesRemotely() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "chatStreaming": true,
      ],
    ])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer { service.endOutboundEnvelopeCaptureForTesting() }

    try await service.subscribeToChatEvents(sessionId: "session-1")
    service.resetOutboundEnvelopeCaptureForTesting()
    service.scheduleChatEventUnsubscribe(
      sessionId: "session-1",
      delayNanoseconds: 2_000_000
    )
    let evictionDeadline = Date().addingTimeInterval(1)
    while !service.subscribedChatSessionIds.isEmpty, Date() < evictionDeadline {
      try await Task.sleep(nanoseconds: 1_000_000)
    }

    XCTAssertTrue(service.subscribedChatSessionIds.isEmpty)
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "chat_unsubscribe"), 1)

    service.resetOutboundEnvelopeCaptureForTesting()
    service.retainChatEventSubscription(sessionId: "session-1")
    try await service.subscribeToChatEvents(sessionId: "session-1")

    XCTAssertEqual(service.subscribedChatSessionIds, Set(["session-1"]))
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "chat_subscribe"), 1)

    try await service.unsubscribeFromChatEvents(sessionId: "session-1")
  }

  @MainActor
  func testCredentialClearingRemovesHostBoundTerminalHistoryAndDeliveryState() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try service.seedReliableTerminalInputForTesting(
      sessionId: "terminal-1",
      inputId: "queued-before-unpair",
      data: Data("do not cross hosts".utf8)
    )
    service.seedTerminalBufferForTesting(sessionId: "terminal-1", transcript: "full terminal history")
    service.disconnect(clearCredentials: true)

    XCTAssertNil(service.terminalBuffers["terminal-1"])
    XCTAssertTrue(service.desiredTerminalSessionIdsForTesting().isEmpty)
    XCTAssertTrue(service.subscribedTerminalSessionIds.isEmpty)
    XCTAssertNil(service.terminalInputQueueForTesting(sessionId: "terminal-1"))
    XCTAssertFalse(service.hasTerminalInputTimeoutForTesting(sessionId: "terminal-1"))
    XCTAssertFalse(service.canAcceptTerminalInput(sessionId: "terminal-1"))
  }

  @MainActor
  func testReconnectKeepsActiveTerminalAttachmentAfterConfirmedSubscriptionsReset() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.attachTerminalStream(sessionId: "terminal-reconnect") { _ in }
    service.seedTerminalBufferForTesting(
      sessionId: "terminal-reconnect",
      transcript: "Mac% "
    )

    service.teardownSocketForTesting()

    XCTAssertTrue(service.desiredTerminalSessionIdsForTesting().contains("terminal-reconnect"))
    XCTAssertFalse(service.subscribedTerminalSessionIds.contains("terminal-reconnect"))
    XCTAssertTrue(service.hasTerminalStream(sessionId: "terminal-reconnect"))
    service.disconnect(clearCredentials: false)
  }

  @MainActor
  func testDifferentHostSessionIdCollisionCannotReuseClearedTerminalIntentOrBytes() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let oldHost = HostConnectionProfile(
      hostIdentity: "old-host",
      hostName: "Old Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "old-host",
      lastSuccessfulAddress: "192.168.1.10",
      savedAddressCandidates: ["192.168.1.10"],
      discoveredLanAddresses: ["192.168.1.10"],
      tailscaleAddress: nil
    )
    let newHost = HostConnectionProfile(
      hostIdentity: "new-host",
      hostName: "New Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "new-host",
      lastSuccessfulAddress: "192.168.1.20",
      savedAddressCandidates: ["192.168.1.20"],
      discoveredLanAddresses: ["192.168.1.20"],
      tailscaleAddress: nil
    )

    service.installSavedProfileForTesting(oldHost, token: "old-secret", makeActive: true)
    try service.seedReliableTerminalInputForTesting(
      sessionId: "same-session-id",
      inputId: "old-host-input",
      data: Data("old host bytes".utf8)
    )
    service.seedTerminalBufferForTesting(sessionId: "same-session-id", transcript: "old host transcript")
    service.disconnect(clearCredentials: true)

    service.installSavedProfileForTesting(newHost, token: "new-secret", makeActive: true)
    service.configureConnectedTransportForTesting()
    let submission = service.sendTerminalInput(sessionId: "same-session-id", data: "new host input")

    XCTAssertEqual(
      submission,
      .rejected(message: "Terminal input is waiting for the terminal snapshot.")
    )
    XCTAssertNil(service.terminalBuffers["same-session-id"])
    XCTAssertTrue(service.desiredTerminalSessionIdsForTesting().isEmpty)
    XCTAssertTrue(service.subscribedTerminalSessionIds.isEmpty)
    XCTAssertNil(service.terminalInputQueueForTesting(sessionId: "same-session-id"))
    XCTAssertFalse(service.hasTerminalInputTimeoutForTesting(sessionId: "same-session-id"))
  }

  @MainActor
  func testStableHostSwitchClearsTranscriptWhileSameHostRouteUpdatePreservesIt() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.clearSavedProfilesForTesting()
    defer { service.clearSavedProfilesForTesting() }
    let original = HostConnectionProfile(
      hostIdentity: "stable-host-a",
      hostName: "Mac A",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "stable-host-a",
      lastSuccessfulAddress: "192.168.1.10",
      savedAddressCandidates: ["192.168.1.10"],
      discoveredLanAddresses: ["192.168.1.10"],
      tailscaleAddress: nil
    )
    var sameHostNewRoute = original
    sameHostNewRoute.lastSuccessfulAddress = "100.90.80.70"
    sameHostNewRoute.savedAddressCandidates = ["192.168.1.10", "100.90.80.70"]
    sameHostNewRoute.tailscaleAddress = "100.90.80.70"
    let differentHost = HostConnectionProfile(
      hostIdentity: "stable-host-b",
      hostName: "Mac B",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "stable-host-b",
      lastSuccessfulAddress: "192.168.1.20",
      savedAddressCandidates: ["192.168.1.20"],
      discoveredLanAddresses: ["192.168.1.20"],
      tailscaleAddress: nil
    )

    service.installSavedProfileForTesting(original, token: "secret-a", makeActive: true)
    service.seedTerminalBufferForTesting(sessionId: "shared-session", transcript: "host A transcript")
    service.installSavedProfileForTesting(sameHostNewRoute, token: "secret-a", makeActive: true)
    XCTAssertEqual(service.terminalBuffers["shared-session"], "host A transcript")

    service.installSavedProfileForTesting(differentHost, token: "secret-b", makeActive: true)
    XCTAssertNil(service.terminalBuffers["shared-session"])
    XCTAssertTrue(service.desiredTerminalSessionIdsForTesting().isEmpty)
    XCTAssertTrue(service.subscribedTerminalSessionIds.isEmpty)
  }

  @MainActor
  func testPresenceHeartbeatDoesNotPerturbTerminalDeliveryState() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let data = Data("exact terminal bytes".utf8)
    try service.seedReliableTerminalInputForTesting(
      sessionId: "terminal-1",
      inputId: "input-1",
      data: data
    )
    let before = service.terminalInputQueueForTesting(sessionId: "terminal-1")

    service.scheduleLanePresenceHeartbeatForTesting()

    XCTAssertTrue(service.subscribedTerminalSessionIds.contains("terminal-1"))
    XCTAssertTrue(service.supportsTerminalInputAcknowledgementsForTesting())
    XCTAssertTrue(service.hasTerminalInputTimeoutForTesting(sessionId: "terminal-1"))
    XCTAssertEqual(service.terminalInputQueueForTesting(sessionId: "terminal-1"), before)
    service.disconnect(clearCredentials: false)
  }

  @MainActor
  func testLateDuplicateAckForFirstInputDoesNotCancelSecondInputTimer() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.seedReliableTerminalInputForTesting(
      sessionId: "terminal-1",
      inputId: "input-a",
      data: Data("A".utf8)
    )
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let submission = service.sendTerminalInput(sessionId: "terminal-1", data: "B")
    guard case .awaitingAcknowledgement(let inputB) = submission else {
      return XCTFail("Expected the second input to queue behind input A.")
    }
    service.handleTerminalInputAcknowledgementForTesting([
      "sessionId": "terminal-1",
      "inputId": "input-a",
      "ok": true,
      "duplicate": false,
    ])

    let afterBSent = try XCTUnwrap(service.terminalInputQueueForTesting(sessionId: "terminal-1"))
    XCTAssertNotNil(afterBSent.inFlightItem(
      inputId: inputB,
      generation: service.connectionGenerationForTesting()
    ))
    XCTAssertTrue(service.hasTerminalInputTimeoutForTesting(sessionId: "terminal-1"))
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "terminal_input"), 1)

    service.handleTerminalInputAcknowledgementForTesting([
      "sessionId": "terminal-1",
      "inputId": "input-a",
      "ok": true,
      "duplicate": true,
    ])

    XCTAssertEqual(service.terminalInputQueueForTesting(sessionId: "terminal-1"), afterBSent)
    XCTAssertTrue(service.hasTerminalInputTimeoutForTesting(sessionId: "terminal-1"))
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "terminal_input"), 1)
  }

  @MainActor
  func testRelayReauthorizationLostSuccessRetriesExactSerializedFrame() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let frames = try service.relayReauthorizationExactRetryFramesForTesting(
      requestId: "reauth-request-1",
      payload: [
        "relayAccountToken": "token-1",
        "dpop": ["nonce": "nonce-1", "signature": "signature-1"],
      ],
      sendCount: 3
    )

    XCTAssertEqual(frames.count, 3)
    XCTAssertEqual(Set(frames).count, 1, "A lost success response must retry byte-for-byte.")
    let envelope = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(frames[0].utf8)) as? [String: Any]
    )
    XCTAssertEqual(envelope["requestId"] as? String, "reauth-request-1")
    XCTAssertEqual(envelope["type"] as? String, "relay_reauthorize")
  }

  @MainActor
  func testStaleRelayReauthorizationResultCannotInstallAfterSocketHandoff() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.configureConnectedTransportForTesting()
    let staleContext = try XCTUnwrap(service.relayReauthorizationContextForTesting())
    service.teardownSocketForTesting()
    service.configureConnectedTransportForTesting()
    let lease = SyncRelayAuthorizationLease(
      expiresAtMilliseconds: 20_000,
      refreshAfterMilliseconds: 10_000,
      challenge: "new-challenge",
      graceMilliseconds: 5_000
    )

    XCTAssertThrowsError(try service.installRelayReauthorizationLeaseForTesting(
      lease,
      scheduledGeneration: staleContext.generation,
      scheduledSocketIdentifier: staleContext.socketIdentifier
    )) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertNil(service.relayAuthorizationLeaseForTesting())
    service.disconnect(clearCredentials: false)
  }

  func testChatCommandRequestPayloadsEncodeExpectedShapes() throws {
    let subscribe = try jsonDictionary(from: AgentChatSubscriptionRequest(sessionId: "session-1"))
    XCTAssertEqual(subscribe["sessionId"] as? String, "session-1")

    let interrupt = try jsonDictionary(from: AgentChatInterruptRequest(sessionId: "session-1"))
    XCTAssertEqual(interrupt["sessionId"] as? String, "session-1")
    XCTAssertNil(interrupt["mode"], "Legacy chat.interrupt must keep its original payload shape.")

    let queueAwareInterrupt = try jsonDictionary(from: AgentChatInterruptRequest(
      sessionId: "session-1",
      mode: .stopOnly
    ))
    XCTAssertEqual(queueAwareInterrupt["sessionId"] as? String, "session-1")
    XCTAssertEqual(queueAwareInterrupt["mode"] as? String, "stop_only")

    let restoreQueue = try jsonDictionary(from: AgentChatRestoreCancelledQueueRequest(
      sessionId: "session-1",
      recoveryId: "recovery-1"
    ))
    XCTAssertEqual(restoreQueue["sessionId"] as? String, "session-1")
    XCTAssertEqual(restoreQueue["recoveryId"] as? String, "recovery-1")

    let steer = try jsonDictionary(from: AgentChatSteerRequest(sessionId: "session-1", text: "Keep going"))
    XCTAssertEqual(steer["sessionId"] as? String, "session-1")
    XCTAssertEqual(steer["text"] as? String, "Keep going")

    let cancel = try jsonDictionary(from: AgentChatCancelSteerRequest(
      sessionId: "session-1",
      steerId: "steer-1"
    ))
    XCTAssertEqual(cancel["sessionId"] as? String, "session-1")
    XCTAssertEqual(cancel["steerId"] as? String, "steer-1")
    XCTAssertNil(cancel["requireQueued"], "Ordinary cancel must also clear persisted messages without a live runtime.")

    let sessionId = try jsonDictionary(from: AgentChatSessionIdRequest(sessionId: "session-1"))
    XCTAssertEqual(sessionId["sessionId"] as? String, "session-1")

    let approve = try jsonDictionary(from: AgentChatApproveRequest(
      sessionId: "session-1",
      itemId: "approval-1",
      decision: .acceptForSession,
      responseText: "Proceed"
    ))
    XCTAssertEqual(approve["sessionId"] as? String, "session-1")
    XCTAssertEqual(approve["itemId"] as? String, "approval-1")
    XCTAssertEqual(approve["decision"] as? String, "accept_for_session")
    XCTAssertEqual(approve["responseText"] as? String, "Proceed")

    let respond = try jsonDictionary(from: AgentChatRespondToInputRequest(
      sessionId: "session-1",
      itemId: "question-1",
      decision: .decline,
      answers: [
        "choice": .string("later"),
        "files": .strings(["Sources/App.swift", "Sources/WorkView.swift"])
      ],
      responseText: "Not yet"
    ))
    XCTAssertEqual(respond["decision"] as? String, "decline")
    let respondAnswers = respond["answers"] as? [String: Any]
    XCTAssertEqual(respondAnswers?["choice"] as? String, "later")
    XCTAssertEqual(respondAnswers?["files"] as? [String], ["Sources/App.swift", "Sources/WorkView.swift"])

    let update = try jsonDictionary(from: AgentChatUpdateSessionRequest(
      sessionId: "session-1",
      title: "Review run",
      modelId: "claude-sonnet-4",
      reasoningEffort: "high",
      codexFastMode: true,
      permissionMode: "edit",
      interactionMode: "plan",
      claudePermissionMode: "default",
      codexApprovalPolicy: "on-request",
      codexSandbox: "workspace-write",
      codexConfigSource: "flags",
      unifiedPermissionMode: "edit",
      computerUse: .object(["enabled": .bool(true)])
    ))
    XCTAssertEqual(update["modelId"] as? String, "claude-sonnet-4")
    XCTAssertEqual(update["permissionMode"] as? String, "edit")
    XCTAssertEqual(update["codexFastMode"] as? Bool, true)
    let computerUse = update["computerUse"] as? [String: Any]
    XCTAssertEqual(computerUse?["enabled"] as? Bool, true)
  }

  func testStaleSendCallbackGuardOnlyHandlesActiveSocket() {
    let url = URL(string: "ws://example.com:8787")!
    let activeSocket = URLSession.shared.webSocketTask(with: url)
    let staleSocket = URLSession.shared.webSocketTask(with: url)

    XCTAssertTrue(shouldHandleSocketSendCompletionError(currentSocket: activeSocket, callbackSocket: activeSocket))
    XCTAssertFalse(shouldHandleSocketSendCompletionError(currentSocket: activeSocket, callbackSocket: staleSocket))
    XCTAssertFalse(shouldHandleSocketSendCompletionError(currentSocket: nil, callbackSocket: staleSocket))
  }

  func testDatabaseReplaceLaneSnapshotsWithoutProjectRowUsesFriendlyError() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeLaneHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    XCTAssertThrowsError(try database.replaceLaneSnapshots([])) { error in
      XCTAssertEqual((error as NSError).localizedDescription, SyncHydrationMessaging.waitingForProjectData)
    }

    database.close()
  }

  func testDatabaseReplacePullRequestHydrationWithoutProjectRowUsesFriendlyError() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    XCTAssertThrowsError(
      try database.replacePullRequestHydration(
        PullRequestRefreshPayload(refreshedCount: 0, prs: [], snapshots: [])
      )
    ) { error in
      XCTAssertEqual((error as NSError).localizedDescription, SyncHydrationMessaging.waitingForProjectData)
    }

    database.close()
  }

  func testDatabaseFetchPullRequestListItemsCanFilterByLane() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values (
        'lane-a', 'project-1', 'Lane A', null, 'worktree', 'main', 'feature/a', '/tmp/project/a',
        null, 0, null, null, null, null, null,
        'active', '2026-03-17T00:00:00.000Z', null
      );
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values (
        'lane-b', 'project-1', 'Lane B', null, 'worktree', 'main', 'feature/b', '/tmp/project/b',
        null, 0, null, null, null, null, null,
        'active', '2026-03-17T00:00:00.000Z', null
      );
      insert into pull_requests (
        id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, github_node_id,
        title, state, base_branch, head_branch, checks_status, review_status, additions, deletions,
        last_synced_at, created_at, updated_at
      ) values (
        'pr-a', 'project-1', 'lane-a', 'ade', 'repo', 101, 'https://github.com/ade/repo/pull/101',
        null, 'Lane A PR', 'open', 'main', 'feature/a', 'success', 'approved', 10, 2,
        '2026-03-17T00:10:00.000Z', '2026-03-17T00:00:00.000Z', '2026-03-17T00:10:00.000Z'
      );
      insert into pull_requests (
        id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, github_node_id,
        title, state, base_branch, head_branch, checks_status, review_status, additions, deletions,
        last_synced_at, created_at, updated_at
      ) values (
        'pr-b', 'project-1', 'lane-b', 'ade', 'repo', 102, 'https://github.com/ade/repo/pull/102',
        null, 'Lane B PR', 'open', 'main', 'feature/b', 'success', 'approved', 4, 1,
        '2026-03-17T00:11:00.000Z', '2026-03-17T00:00:00.000Z', '2026-03-17T00:11:00.000Z'
      );
    """)

    let allPullRequests = database.fetchPullRequestListItems()
    let laneAPullRequests = database.fetchPullRequestListItems(forLane: "lane-a")

    XCTAssertEqual(allPullRequests.map(\.id).sorted(), ["pr-a", "pr-b"])
    XCTAssertEqual(laneAPullRequests.map(\.id), ["pr-a"])
    XCTAssertEqual(laneAPullRequests.first?.laneName, "Lane A")

    database.close()
  }

  func testDatabaseScopesPullRequestReadsByActiveProject() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z'),
        ('project-2', '/tmp/project-two', 'Project Two', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T02:00:00.000Z');
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values
        ('lane-one', 'project-1', 'One', null, 'worktree', 'main', 'feature/one', '/tmp/project-one/.ade/worktrees/one',
         null, 0, null, null, null, null, null, 'active', '2026-04-22T00:10:00.000Z', null),
        ('lane-two', 'project-2', 'Two', null, 'worktree', 'main', 'feature/two', '/tmp/project-two/.ade/worktrees/two',
         null, 0, null, null, null, null, null, 'active', '2026-04-22T00:20:00.000Z', null);
      insert into pull_requests (
        id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, github_node_id,
        title, state, base_branch, head_branch, checks_status, review_status, additions, deletions,
        last_synced_at, created_at, updated_at
      ) values
        ('pr-one', 'project-1', 'lane-one', 'ade', 'repo', 101, 'https://github.com/ade/repo/pull/101',
         null, 'Project one PR', 'open', 'main', 'feature/one', 'success', 'approved', 10, 2,
         '2026-04-22T00:30:00.000Z', '2026-04-22T00:00:00.000Z', '2026-04-22T00:30:00.000Z'),
        ('pr-two', 'project-2', 'lane-two', 'ade', 'repo', 202, 'https://github.com/ade/repo/pull/202',
         null, 'Project two PR', 'open', 'main', 'feature/two', 'pending', 'requested', 4, 1,
         '2026-04-22T00:40:00.000Z', '2026-04-22T00:00:00.000Z', '2026-04-22T00:40:00.000Z');
      insert into pull_request_snapshots(pr_id, updated_at) values
        ('pr-one', '2026-04-22T00:30:00.000Z'),
        ('pr-two', '2026-04-22T00:40:00.000Z');
    """)

    database.setActiveProjectId("project-1")
    XCTAssertEqual(database.fetchPullRequests().map(\.id), ["pr-one"])
    XCTAssertEqual(database.fetchPullRequestListItems().map(\.id), ["pr-one"])
    XCTAssertEqual(database.fetchPullRequestListItems(forLane: "lane-one").map(\.id), ["pr-one"])
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: "pr-one"))
    XCTAssertNil(database.fetchPullRequestSnapshot(prId: "pr-two"))

    database.setActiveProjectId("project-2")
    XCTAssertEqual(database.fetchPullRequests().map(\.id), ["pr-two"])
    XCTAssertEqual(database.fetchPullRequestListItems().map(\.id), ["pr-two"])
    XCTAssertEqual(database.fetchPullRequestListItems(forLane: "lane-two").map(\.id), ["pr-two"])
    XCTAssertNil(database.fetchPullRequestSnapshot(prId: "pr-one"))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: "pr-two"))

    database.close()
  }

  func testDatabaseListsMobileProjectsAndScopesCachedRuntimeByActiveProject() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z'),
        ('project-2', '/tmp/project-two', 'Project Two', 'develop', '2026-04-22T00:00:00.000Z', '2026-04-22T02:00:00.000Z');
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values
        ('lane-one', 'project-1', 'One', null, 'worktree', 'main', 'feature/one', '/tmp/project-one/.ade/worktrees/one',
         null, 0, null, null, null, null, null, 'active', '2026-04-22T00:10:00.000Z', null),
        ('lane-two', 'project-2', 'Two', null, 'worktree', 'develop', 'feature/two', '/tmp/project-two/.ade/worktrees/two',
         null, 0, null, null, null, null, null, 'active', '2026-04-22T00:20:00.000Z', null);
      create table if not exists files_workspaces (
        id text primary key,
        kind text not null,
        lane_id text,
        name text not null,
        root_path text not null,
        is_read_only_by_default integer not null default 1,
        updated_at text not null
      );
    """)

    let projects = database.listMobileProjects()
    XCTAssertEqual(projects.map(\.id), ["project-2", "project-1"])
    XCTAssertEqual(projects.first(where: { $0.id == "project-1" })?.laneCount, 1)
    XCTAssertEqual(projects.first(where: { $0.id == "project-2" })?.defaultBaseRef, "develop")
    XCTAssertTrue(projects.allSatisfy(\.isCached))

    database.setActiveProjectId("project-1")
    try database.replaceTerminalSessions([
      makeTerminalSessionSummary(
        id: "session-one",
        laneId: "lane-one",
        laneName: "One",
        toolType: "codex-chat",
        title: "Project one chat"
      ),
    ])
    try database.replaceFilesWorkspaces([
      FilesWorkspace(
        id: "workspace-one",
        kind: "worktree",
        laneId: "lane-one",
        name: "One",
        rootPath: "/tmp/project-one/.ade/worktrees/one",
        isReadOnlyByDefault: false
      ),
    ])

    database.setActiveProjectId("project-2")
    try database.replaceTerminalSessions([
      makeTerminalSessionSummary(
        id: "session-two",
        laneId: "lane-two",
        laneName: "Two",
        toolType: "claude-chat",
        title: "Project two chat"
      ),
    ])
    try database.replaceFilesWorkspaces([
      FilesWorkspace(
        id: "workspace-two",
        kind: "worktree",
        laneId: "lane-two",
        name: "Two",
        rootPath: "/tmp/project-two/.ade/worktrees/two",
        isReadOnlyByDefault: false
      ),
    ])

    XCTAssertEqual(database.fetchLanes(includeArchived: true).map(\.id), ["lane-two"])
    XCTAssertEqual(database.fetchSessions().map(\.id), ["session-two"])
    XCTAssertEqual(database.listWorkspaces().map(\.id), ["workspace-two"])

    database.setActiveProjectId("project-1")
    XCTAssertEqual(database.fetchLanes(includeArchived: true).map(\.id), ["lane-one"])
    XCTAssertEqual(database.fetchSessions().map(\.id), ["session-one"])
    XCTAssertEqual(database.listWorkspaces().map(\.id), ["workspace-one"])

    database.close()
  }

  /// Remove… sends each folder's removal on the link of the computer that
  /// holds it, never on the focused machine's link. A removed folder's saved
  /// row stays off the phone's list (the machine never deletes it) until the
  /// machine lists the folder again.
  @MainActor
  func testHubRemovalGoesOnlyToTheCopysComputerAndKeepsTheSavedRowOff() async throws {
    let keys = [
      "ade.sync.activeProjectId",
      "ade.sync.activeProjectRootPath",
      "ade.sync.activeProjectHostIdentity",
      "ade.sync.hostProfile",
      "ade.sync.hostProfiles",
      "ade.sync.hiddenProjects",
      "ade.sync.hiddenProjects.host-1",
      "ade.sync.removedFromHostProjects.host-1",
    ]
    keys.forEach { UserDefaults.standard.removeObject(forKey: $0) }
    defer { keys.forEach { UserDefaults.standard.removeObject(forKey: $0) } }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('db-project', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let hello: ([[String: Any]]) -> [String: Any] = { projects in
      [
        "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
        "features": ["projectCatalog": true],
        "projects": projects,
      ]
    }
    let service = SyncService(database: database)
    try service.applyHelloPayloadForTesting(hello([]))
    service.setActiveProjectForTesting(projectId: "db-project", rootPath: "/tmp/project-one")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: true)
      database.close()
    }
    let focused = try XCTUnwrap(service.focusedMachineKey)
    func copy(on phoneKey: String?) -> HubRemovalCopy {
      HubRemovalCopy(computerKey: "mk-any", computerName: "A computer", phoneKey: phoneKey, projectId: "db-project", rootPath: "/tmp/project-one")
    }

    // Another computer with no live link, and a copy with no link at all:
    // refused as unreachable, and nothing goes out on the focused link.
    for phoneKey in ["machine:mini-id", nil] as [String?] {
      do {
        try await hubRemoveCopy(copy(on: phoneKey), sync: service, fleet: MachineFleet())
        XCTFail("A copy on \(phoneKey ?? "no link") must not be removed through the focused machine.")
      } catch {
        XCTAssertEqual((error as NSError).code, 14)
      }
    }
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "project_forget_request"), 0)
    XCTAssertTrue(service.projects.contains { $0.id == "db-project" })

    // The focused computer's copy goes out on the focused link.
    let removal = Task { try await hubRemoveCopy(copy(on: focused), sync: service, fleet: MachineFleet()) }
    var requestId: String?
    for _ in 0..<1_000 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "project_forget_request").first
    }
    let sent = try XCTUnwrap(requestId, "project_forget_request never went out")
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "project_forget_request"), 1)
    service.completeCapturedRequestForTesting(requestId: sent, result: ["ok": true])
    try await removal.value
    XCTAssertNil(service.activeProjectId)
    XCTAssertFalse(service.projects.contains { $0.id == "db-project" })

    // The saved row is still in the database; it stays off after a refresh
    // and after the app starts again.
    service.refreshProjectCatalog()
    XCTAssertFalse(service.projects.contains { $0.id == "db-project" })
    let relaunched = SyncService(database: database)
    try relaunched.applyHelloPayloadForTesting(hello([]))
    XCTAssertFalse(relaunched.projects.contains { $0.id == "db-project" })

    // Added back on the computer: its catalog lists the folder, so it shows.
    try service.applyHelloPayloadForTesting(hello([[
      "id": "db-project",
      "displayName": "Project One",
      "rootPath": "/tmp/project-one",
      "defaultBaseRef": "main",
      "lastOpenedAt": "2026-04-22T02:00:00.000Z",
      "laneCount": 1,
      "isAvailable": true,
      "isCached": false,
    ]]))
    XCTAssertTrue(service.projects.contains { $0.id == "db-project" })
    // The mark is gone too: after the next start the saved row shows even
    // before the catalog lists the folder.
    let restarted = SyncService(database: database)
    try restarted.applyHelloPayloadForTesting(hello([]))
    XCTAssertTrue(restarted.projects.contains { $0.id == "db-project" })
  }

  @MainActor
  func testSyncServiceProjectHubDeduplicatesCachedRowsByRootAndKeepsActive() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.set("project-active", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/project-one", forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-stale', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T02:00:00.000Z'),
        ('project-active', '/tmp/project-one/', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values
        ('lane-one', 'project-active', 'One', null, 'worktree', 'main', 'feature/one', '/tmp/project-one/.ade/worktrees/one',
         null, 0, null, null, null, null, null, 'active', '2026-04-22T00:10:00.000Z', null);
    """)

    let service = SyncService(database: database)

    XCTAssertEqual(service.projects.map(\.id), ["project-active"])
    XCTAssertEqual(service.projects.first?.laneCount, 1)
    XCTAssertEqual(service.activeProjectId, "project-active")

    database.close()
  }

  @MainActor
  func testSyncServiceRejectsUncachedProjectSelectionWithoutCatalogSwitch() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)

    let service = SyncService(database: database)
    let projectOne = try XCTUnwrap(service.projects.first(where: { $0.id == "project-1" }))
    service.selectProject(projectOne)
    service.showProjectHub()

    let uncachedProject = MobileProjectSummary(
      id: "project-2",
      displayName: "Project Two",
      rootPath: "/tmp/project-two",
      defaultBaseRef: "main",
      lastOpenedAt: "2026-04-22T02:00:00.000Z",
      laneCount: 0,
      isAvailable: true,
      isCached: false
    )
    service.selectProject(uncachedProject)

    XCTAssertEqual(service.activeProjectId, "project-1")
    XCTAssertEqual(database.currentProjectId(), "project-1")
    XCTAssertTrue(service.shouldShowProjectHub)
    XCTAssertEqual(
      service.lastError,
      "That project has not been cached on this phone yet. Connect to the DAEX machine before opening it."
    )

    database.close()
  }

  @MainActor
  func testSyncServiceClearsRemoteProjectCatalogWhenHelloOmitsCatalog() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.seedRemoteProjectCatalogForTesting([
      MobileProjectSummary(
        id: "remote-only",
        displayName: "Remote Only",
        rootPath: "/tmp/remote-only",
        defaultBaseRef: "main",
        lastOpenedAt: "2026-04-22T02:00:00.000Z",
        laneCount: 1,
        isAvailable: true,
        isCached: false
      ),
    ])
    XCTAssertEqual(service.projects.map(\.id), ["remote-only"])

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
      ],
    ])

    XCTAssertFalse(service.projects.contains { $0.id == "remote-only" })
  }

  @MainActor
  func testSyncServiceSocketOpenWithoutHelloDoesNotConnect() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    service.simulateSocketOpenWithoutHelloForTesting(host: "192.168.1.8")

    XCTAssertEqual(service.connectionState, .connecting)
    XCTAssertNotEqual(service.connectionState, .connected)
  }

  @MainActor
  func testSyncReconnectHelloTimeoutAdvancesToNextCandidateWithoutConnectingFailedSocket() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let attempts = [
      SyncConnectionEndpointAttempt(address: "192.168.1.10", port: 8787),
      SyncConnectionEndpointAttempt(address: "192.168.1.11", port: 8787),
    ]
    var attemptedAddresses: [String] = []
    var failedCandidateStates: [RemoteConnectionState] = []

    let winner = try await syncFirstSuccessfulConnectionEndpoint(attempts) { attempt in
      attemptedAddresses.append(attempt.address)
      service.simulateSocketOpenWithoutHelloForTesting(host: attempt.address)
      if attempt == attempts[0] {
        failedCandidateStates.append(service.connectionState)
        return .failure(NSError(
          domain: "ADE",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for the machine."]
        ))
      }
      do {
        try service.applyHelloPayloadForTesting([
          "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
          "features": [:],
        ])
        return .success(())
      } catch {
        return .failure(error)
      }
    }

    XCTAssertEqual(attemptedAddresses, ["192.168.1.10", "192.168.1.11"])
    XCTAssertEqual(winner, attempts[1])
    XCTAssertEqual(failedCandidateStates, [.connecting])
    XCTAssertEqual(service.connectionState, .connected)
  }

  @MainActor
  func testSyncReconnectHelloErrorAdvancesToNextCandidateWithoutConnectingRejectedSocket() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let attempts = [
      SyncConnectionEndpointAttempt(address: "100.64.0.10", port: 8787),
      SyncConnectionEndpointAttempt(address: "100.64.0.11", port: 8787),
    ]
    var attemptedAddresses: [String] = []
    var failedCandidateStates: [RemoteConnectionState] = []

    let winner = try await syncFirstSuccessfulConnectionEndpoint(attempts) { attempt in
      attemptedAddresses.append(attempt.address)
      service.simulateSocketOpenWithoutHelloForTesting(host: attempt.address)
      if attempt == attempts[0] {
        let error = service.simulateHelloErrorForTesting()
        failedCandidateStates.append(service.connectionState)
        return .failure(error)
      }
      do {
        try service.applyHelloPayloadForTesting([
          "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
          "features": [:],
        ])
        return .success(())
      } catch {
        return .failure(error)
      }
    }

    XCTAssertEqual(attemptedAddresses, ["100.64.0.10", "100.64.0.11"])
    XCTAssertEqual(winner, attempts[1])
    XCTAssertEqual(failedCandidateStates, [.error])
    XCTAssertEqual(service.connectionState, .connected)
  }

  /// A launch's ADE Cloud computer is a fleet machine. With no primary
  /// saved, `loadProfile` never promotes its pairing (the fleet would drop
  /// its link and its chats would list only from an open project); a
  /// computer of the person's own is still picked, even when the cloud
  /// pairing is newer.
  @MainActor
  func testLoadProfileNeverPromotesACloudPairingToPrimary() throws {
    let profileKey = "ade.sync.hostProfile"
    let profilesKey = "ade.sync.hostProfiles"
    let seenKey = SyncService.seenCloudFleetKeysDefaultsKey
    let seenBefore = UserDefaults.standard.stringArray(forKey: seenKey)
    UserDefaults.standard.removeObject(forKey: profileKey)
    UserDefaults.standard.removeObject(forKey: profilesKey)
    // The phone saw this key as one of the account's cloud computers.
    UserDefaults.standard.set(["machine:launch-cloud-host"], forKey: seenKey)
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    let service = SyncService(database: database)
    func pairing(_ identity: String, updatedAt: String) -> HostConnectionProfile {
      HostConnectionProfile(
        hostIdentity: identity,
        hostName: identity,
        port: 8787,
        authKind: "paired",
        pairedDeviceId: "phone-1",
        lastRemoteDbVersion: 0,
        lastHostDeviceId: identity,
        lastSuccessfulAddress: "127.0.0.1",
        savedAddressCandidates: ["127.0.0.1"],
        discoveredLanAddresses: [],
        tailscaleAddress: nil,
        updatedAt: updatedAt
      )
    }
    let cloud = pairing("launch-cloud-host", updatedAt: "2026-11-29T10:00:00Z")
    let own = pairing("own-mac", updatedAt: "2026-11-28T10:00:00Z")
    defer {
      service.clearReconnectProfileForTesting(cloud)
      service.clearReconnectProfileForTesting(own)
      database.close()
      UserDefaults.standard.removeObject(forKey: profileKey)
      UserDefaults.standard.removeObject(forKey: profilesKey)
      UserDefaults.standard.set(seenBefore, forKey: seenKey)
    }

    service.configureReconnectProfileForTesting(cloud, token: "cloud-token")
    // The fallback only picks a pairing whose token is stored. An unsigned
    // build has no keychain: every pairing then looks token-less and the
    // test would pass without proving anything.
    guard service.hasCredentialForTesting(cloud) else {
      throw XCTSkip("The keychain cannot store a token in this build (unsigned); run it on a signed build.")
    }
    UserDefaults.standard.removeObject(forKey: profileKey)
    XCTAssertNil(service.loadProfile())

    service.configureReconnectProfileForTesting(own, token: "own-token")
    UserDefaults.standard.removeObject(forKey: profileKey)
    XCTAssertEqual(service.loadProfile()?.hostIdentity, "own-mac")
  }

  @MainActor
  func testSyncServiceHelloStampsWinningRouteSuccessState() throws {
    let profileKey = "ade.sync.hostProfile"
    let profilesKey = "ade.sync.hostProfiles"
    UserDefaults.standard.removeObject(forKey: profileKey)
    UserDefaults.standard.removeObject(forKey: profilesKey)
    defer {
      UserDefaults.standard.removeObject(forKey: profileKey)
      UserDefaults.standard.removeObject(forKey: profilesKey)
    }
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [:],
    ])

    let profile = try XCTUnwrap(service.loadProfile())
    XCTAssertEqual(profile.lastSuccessfulAddress, "127.0.0.1")
    XCTAssertNotNil(
      profile.endpointStates?.first { $0.endpoint == "127.0.0.1" }?.lastSucceededAt
    )
  }

  @MainActor
  func testSyncServiceAcceptsLegacyHelloInLimitedCompatibilityMode() async throws {
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer { UserDefaults.standard.removeObject(forKey: pendingOperationsKey) }
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .limited)
    XCTAssertEqual(service.hostCompatibilityMissingActions, ["commandRouting"])
    XCTAssertFalse(service.supportsRemoteAction("usage.getAdeStats"))
    XCTAssertFalse(service.supportsRemoteAction("analytics.setClientEnabled"))
    XCTAssertFalse(service.supportsRemoteAction("prs.getMobileGithubDetail"))
    XCTAssertFalse(service.supportsRemoteAction("work.updateSessionMeta"))
    XCTAssertFalse(service.supportsExternalSessionDetail)
    XCTAssertFalse(service.supportsChatRemoteAction("chat.cancelScheduledWork", sessionId: "chat-legacy"))
    XCTAssertFalse(service.supportsChatRemoteAction("chat.setScheduledWorkPaused", sessionId: "chat-legacy"))
    XCTAssertFalse(service.supportsChatRemoteAction("chat.dispatchSteer", sessionId: "chat-legacy"))
    XCTAssertFalse(service.supportsChatRemoteAction("chat.interruptWithQueueMode", sessionId: "chat-legacy"))
    XCTAssertFalse(service.supportsChatRemoteAction("chat.restoreCancelledQueue", sessionId: "chat-legacy"))
    try await service.updateSessionMeta(sessionId: "chat-legacy", title: "Local-only rename")
    XCTAssertEqual(service.pendingOperationCount, 0)
    do {
      _ = try await service.cancelScheduledWork(sessionId: "chat-legacy", scheduleId: "cron-1")
      XCTFail("A legacy host must reject scheduled-work cancellation before transport")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
    }
    do {
      _ = try await service.setScheduledWorkPaused(sessionId: "chat-legacy", paused: true)
      XCTFail("A legacy host must reject scheduled-work pause before transport")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
    }
    do {
      _ = try await service.restoreCancelledChatQueue(
        sessionId: "chat-legacy",
        recoveryId: "recovery-1"
      )
      XCTFail("A legacy host must reject queue restoration before transport")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
    }
    do {
      _ = try await service.fetchPrMobileGithubDetail(
        repoOwner: "arul28",
        repoName: "ADE",
        githubPrNumber: 849
      )
      XCTFail("A legacy host must reject aggregate PR detail before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 17)
      XCTAssertEqual(nsError.userInfo["ADEErrorCode"] as? String, "unsupported_action")
    }
    let analyticsOptOutAcknowledged = await service.setProductAnalyticsClientEnabled(false)
    XCTAssertTrue(analyticsOptOutAcknowledged)
  }

  @MainActor
  func testExternalSessionDetailRejectsHostWithoutAdvertisedAction() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }
    // The queue stays in the simulator between runs.
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)

    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
      "features": [
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "work.listExternalSessions",
            "scope": "project",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertFalse(service.supportsExternalSessionDetail)
    do {
      _ = try await service.getExternalSessionDetail(provider: "claude", sessionId: "external-1")
      XCTFail("A host that omits the detail action must reject the request locally")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
      XCTAssertEqual(service.pendingOperationCount, 0)
    }
  }

  @MainActor
  func testLegacyHostWithoutLinearCommandsGatesMobileLinearActions() throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.send",
            "policy": ["viewerAllowed": true, "queueable": true],
          ]],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .limited)
    XCTAssertFalse(service.supportsRemoteAction("cto.startLinearMobileOAuth"))
    XCTAssertFalse(service.supportsRemoteAction("cto.setLinearToken"))
    XCTAssertFalse(service.supportsRemoteAction("cto.clearLinearToken"))
  }

  @MainActor
  func testHostAdvertisingLinearCommandsEnablesMobileLinearActions() throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    let linearActions = [
      "cto.startLinearMobileOAuth",
      "cto.completeLinearMobileOAuth",
      "cto.setLinearToken",
      "cto.clearLinearToken",
    ]
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": linearActions.map { action in
            [
              "action": action,
              "policy": ["viewerAllowed": true, "queueable": false],
            ]
          },
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": [],
          "missingActions": [],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .full)
    XCTAssertTrue(service.supportsRemoteAction("cto.startLinearMobileOAuth"))
    XCTAssertTrue(service.supportsRemoteAction("cto.completeLinearMobileOAuth"))
    XCTAssertTrue(service.supportsRemoteAction("cto.setLinearToken"))
    XCTAssertTrue(service.supportsRemoteAction("cto.clearLinearToken"))
  }

  /// Current brains mark the Linear credential writes host-local
  /// (`viewerAllowed: false`), so the mobile Linear screen must hide the API-key
  /// and disconnect affordances even though the actions are advertised. An
  /// older brain that still advertises them as viewer-allowed must keep them
  /// available, so connecting to an old host does not regress.
  @MainActor
  func testLinearCredentialWritesAreViewerGatedButLegacyHostsStayAllowed() throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }

    let deniedDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { deniedDatabase.close() }
    let deniedService = SyncService(database: deniedDatabase)
    try deniedService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-current",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            ["action": "cto.setLinearToken", "policy": ["viewerAllowed": false]],
            ["action": "cto.clearLinearToken", "policy": ["viewerAllowed": false]],
            ["action": "sync.getWebPairingInfo", "policy": ["viewerAllowed": false]],
            ["action": "cto.startLinearMobileOAuth", "policy": ["viewerAllowed": true]],
          ],
        ],
      ],
    ])

    XCTAssertTrue(deniedService.supportsRemoteAction("cto.setLinearToken"))
    XCTAssertFalse(deniedService.supportsViewerRemoteAction("cto.setLinearToken"))
    XCTAssertFalse(deniedService.supportsViewerRemoteAction("cto.clearLinearToken"))
    XCTAssertFalse(deniedService.supportsViewerRemoteAction("sync.getWebPairingInfo"))
    // OAuth is the surviving mobile connect path and stays viewer-allowed.
    XCTAssertTrue(deniedService.supportsViewerRemoteAction("cto.startLinearMobileOAuth"))

    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    let legacyDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { legacyDatabase.close() }
    let legacyService = SyncService(database: legacyDatabase)
    try legacyService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-legacy",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            ["action": "cto.setLinearToken", "policy": ["viewerAllowed": true]],
            ["action": "cto.clearLinearToken", "policy": ["viewerAllowed": true]],
          ],
        ],
      ],
    ])

    XCTAssertTrue(legacyService.supportsViewerRemoteAction("cto.setLinearToken"))
    XCTAssertTrue(legacyService.supportsViewerRemoteAction("cto.clearLinearToken"))
  }

  @MainActor
  func testSyncServiceReadsExplicitFullMobileCompatibilityFromHello() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            [
              "action": "chat.send",
              "policy": [
                "viewerAllowed": true,
                "queueable": true,
              ],
            ],
            [
              "action": "chat.cancelScheduledWork",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.createScheduledWork",
              "policy": [
                "viewerAllowed": false,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.setScheduledWorkPaused",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.dispatchSteer",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.interruptWithQueueMode",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.stopTask",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
            [
              "action": "chat.restoreCancelledQueue",
              "policy": [
                "viewerAllowed": true,
                "queueable": false,
              ],
            ],
          ],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .full)
    XCTAssertEqual(service.hostCompatibilityMissingActions, [])
    XCTAssertTrue(service.supportsRemoteAction("chat.send"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.cancelScheduledWork", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.createScheduledWork", sessionId: "chat-1"))
    XCTAssertFalse(service.canInvokeChatRemoteAction("chat.createScheduledWork", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.setScheduledWorkPaused", sessionId: "chat-1"))
    XCTAssertFalse(service.isChatRemoteActionQueueable("chat.setScheduledWorkPaused", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.dispatchSteer", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.interruptWithQueueMode", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.stopTask", sessionId: "chat-1"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.restoreCancelledQueue", sessionId: "chat-1"))
    service.configureConnectedTransportForTesting()
    XCTAssertTrue(service.canInvokeChatRemoteAction("chat.setScheduledWorkPaused", sessionId: "chat-1"))
    service.disconnect()
    XCTAssertFalse(service.supportsRemoteAction("usage.getAdeStats"))
    XCTAssertFalse(service.supportsRemoteAction("analytics.setClientEnabled"))
    let analyticsOptInAcknowledged = await service.setProductAnalyticsClientEnabled(true)
    XCTAssertTrue(analyticsOptInAcknowledged)
  }

  @MainActor
  func testScheduledWorkCancellationStaysGatedWhenAdvertisedHostOmitsAction() async throws {
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer { UserDefaults.standard.removeObject(forKey: pendingOperationsKey) }
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.send",
            "policy": ["viewerAllowed": true, "queueable": true],
          ]],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertFalse(service.supportsRemoteAction("work.updateSessionMeta"))
    XCTAssertFalse(service.supportsChatRemoteAction("chat.cancelScheduledWork", sessionId: "chat-1"))
    XCTAssertFalse(service.canInvokeChatRemoteAction("chat.cancelScheduledWork", sessionId: "chat-1"))
    try await service.updateSessionMeta(sessionId: "chat-1", title: "Local-only rename")
    XCTAssertEqual(service.pendingOperationCount, 0)
    do {
      _ = try await service.cancelScheduledWork(sessionId: "chat-1", scheduleId: "cron-1")
      XCTFail("An unadvertised cancellation action must be rejected before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
    }
  }

  /// A viewer device keeps the `Resume now` button (the host advertises the
  /// action) and must be told the truth when it taps: viewer, not "update ADE".
  @MainActor
  func testResumeUsageLimitNowTellsViewerDevicesTheRealCause() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            [
              "action": "chat.send",
              "policy": ["viewerAllowed": true, "queueable": true],
            ],
            [
              "action": "chat.resumeUsageLimitNow",
              "policy": ["viewerAllowed": false, "queueable": false],
            ],
          ],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()

    // Advertised, so the affordance stays visible — only the tap fails, and it
    // fails with the viewer wording.
    XCTAssertTrue(service.supportsChatRemoteAction("chat.resumeUsageLimitNow", sessionId: "chat-1"))
    XCTAssertFalse(service.canInvokeChatRemoteAction("chat.resumeUsageLimitNow", sessionId: "chat-1"))
    do {
      try await service.resumeUsageLimitNow(sessionId: "chat-1")
      XCTFail("A viewer device must not be able to resume a usage-limited chat")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
      XCTAssertEqual(nsError.localizedDescription, "This action is not available from a viewer device.")
      XCTAssertFalse(nsError.localizedDescription.contains("Update ADE"))
    }
  }

  /// Reset spending must use the same viewer capability gate as the rest of
  /// the host-only command surface, so an advertised but denied action fails
  /// before it reaches the transport.
  @MainActor
  func testUsageResetCreditIsViewerGated() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            [
              "action": "usage.consumeResetCredit",
              "policy": ["viewerAllowed": false, "queueable": false],
            ],
          ],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()

    XCTAssertTrue(service.supportsRemoteAction("usage.consumeResetCredit"))
    XCTAssertFalse(service.supportsViewerRemoteAction("usage.consumeResetCredit"))
    XCTAssertFalse(service.canInvokeRemoteAction("usage.consumeResetCredit"))
    do {
      _ = try await service.consumeUsageResetCredit(accountId: "codex:one")
      XCTFail("A viewer device must not spend a host reset credit")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
      XCTAssertEqual(nsError.localizedDescription, "This action is not available from a viewer device.")
    }
  }

  /// A controller device must be able to spend a banked reset credit.
  ///
  /// The host registers `usage.consumeResetCredit` as `viewerAllowed: false,
  /// controllerAllowed: true`. Dropping `controllerAllowed` — which is exactly
  /// what happened — leaves the gate reading "viewer only" for every paired
  /// device, so the phone hides the "Use reset" button from the one device
  /// class that is allowed to press it. Both halves are pinned here: the
  /// controller grant opens the gate, and the bare `viewerAllowed: false`
  /// still closes it.
  @MainActor
  func testUsageResetCreditIsInvokableForAControllerPolicy() async throws {
    func service(policy: [String: Any]) throws -> SyncService {
      let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
      try service.applyHelloPayloadForTesting([
        "brain": [
          "deviceId": "host-1",
          "deviceName": "Mac Studio",
        ],
        "features": [
          "projectCatalog": false,
          "commandRouting": [
            "mode": "allowlisted",
            "actions": [
              [
                "action": "usage.consumeResetCredit",
                "policy": policy,
              ],
            ],
          ],
        ],
      ])
      service.configureConnectedTransportForTesting()
      return service
    }

    let controller = try service(policy: ["viewerAllowed": false, "controllerAllowed": true])
    XCTAssertTrue(controller.supportsRemoteAction("usage.consumeResetCredit"))
    XCTAssertTrue(controller.supportsViewerRemoteAction("usage.consumeResetCredit"))
    XCTAssertTrue(
      controller.canInvokeRemoteAction("usage.consumeResetCredit"),
      "A controller-allowed reset credit must stay tappable — hiding it is the regression."
    )

    // The same descriptor without the controller grant is still closed, so a
    // host that really does mean host-only keeps the affordance hidden.
    let viewerOnly = try service(policy: ["viewerAllowed": false])
    XCTAssertTrue(viewerOnly.supportsRemoteAction("usage.consumeResetCredit"))
    XCTAssertFalse(viewerOnly.supportsViewerRemoteAction("usage.consumeResetCredit"))
    XCTAssertFalse(viewerOnly.canInvokeRemoteAction("usage.consumeResetCredit"))
  }

  /// Dismissing a pending chat question is a host mutation too: keep the card
  /// visible to a viewer, but reject the tap before it reaches the transport.
  @MainActor
  func testDismissChatPendingInputIsViewerGated() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            [
              "action": "chat.dismissPendingInput",
              "policy": ["viewerAllowed": false, "queueable": false],
            ],
          ],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()

    XCTAssertTrue(service.supportsChatRemoteAction("chat.dismissPendingInput", sessionId: "chat-1"))
    XCTAssertFalse(service.canInvokeChatRemoteAction("chat.dismissPendingInput", sessionId: "chat-1"))
    do {
      try await service.dismissChatPendingInput(sessionId: "chat-1", itemId: "item-1")
      XCTFail("A viewer device must not dismiss a host chat question")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
      XCTAssertEqual(nsError.localizedDescription, "This action is not available from a viewer device.")
    }
  }

  func testWorkUsageResetOutcomeIsKeyedByAccountId() {
    let outcomes = [
      "codex:one": "Reset applied.",
      "codex:two": "No reset credit left.",
    ]
    XCTAssertEqual(workUsageResetOutcome(accountId: "codex:one", outcomes: outcomes), "Reset applied.")
    XCTAssertEqual(workUsageResetOutcome(accountId: "codex:two", outcomes: outcomes), "No reset credit left.")
    XCTAssertNil(workUsageResetOutcome(accountId: "codex:three", outcomes: outcomes))
  }

  /// Owner device, advertised action, but nothing live to send over: the message
  /// names the connection, not the host version.
  @MainActor
  func testResumeUsageLimitNowRequiresALiveConnection() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [
            [
              "action": "chat.send",
              "policy": ["viewerAllowed": true, "queueable": true],
            ],
            [
              "action": "chat.resumeUsageLimitNow",
              "policy": ["viewerAllowed": true, "queueable": false],
            ],
          ],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])

    XCTAssertTrue(service.supportsChatRemoteAction("chat.resumeUsageLimitNow", sessionId: "chat-1"))
    do {
      try await service.resumeUsageLimitNow(sessionId: "chat-1")
      XCTFail("Resuming without a live connection must be rejected before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
      XCTAssertEqual(
        nsError.localizedDescription,
        "This action requires a live connection to the machine."
      )
    }
  }

  /// An older brain never advertises the action, which is what hides the button.
  @MainActor
  func testResumeUsageLimitNowStaysGatedWhenHostOmitsAction() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.send",
            "policy": ["viewerAllowed": true, "queueable": true],
          ]],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()

    // The older brain omits the action, and that must NOT cost the pairing its
    // full mode: `chat.resumeUsageLimitNow` is an optional mobile action, so a
    // new phone against an old host still connects fully and merely hides the
    // button.
    XCTAssertEqual(service.hostCompatibilityMode, .full)
    XCTAssertFalse(service.supportsChatRemoteAction("chat.resumeUsageLimitNow", sessionId: "chat-1"))
    do {
      _ = try await service.resumeUsageLimitNow(sessionId: "chat-1")
      XCTFail("An unadvertised resume action must be rejected before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 15)
    }
  }

  /// `chat.getFallbackChain`'s answer from a current brain (triggers listed)
  /// and from one before triggers: both decode, extra or odd fields drop alone.
  func testFallbackChainViewDecodesWithAndWithoutTriggers() throws {
    let current = #"""
    {
      "sessionId": "cto-1", "provider": "claude", "modelId": "anthropic/claude-sonnet-5",
      "fallbackChain": {
        "steps": [
          {"modelId": "openai/gpt-5.5", "provider": "codex", "reasoningEffort": "high"},
          {"modelId": "anthropic/claude-opus-5", "provider": "claude", "account": {"kind": "account", "instanceId": "claude-2"}, "accountLabel": "work@example.com"},
          {"modelId": "anthropic/claude-haiku-5", "provider": "claude", "account": {"kind": "most_room"}},
          {"provider": "cursor"},
          {"modelId": "cursor/composer-2", "provider": "cursor", "account": {"kind": "future_rule"}, "newField": 1}
        ],
        "end": "stop", "returnWhenReset": true, "updatedAt": "2026-12-01T10:00:00.000Z",
        "triggers": ["overloaded", "not_a_trigger", "access"]
      },
      "fallbackChainState": {"stepIndex": 1, "origin": {"provider": "claude", "model": "claude-sonnet-5", "label": "Claude Sonnet 5"}, "returnAt": "2026-12-01T11:00:00.000Z", "limited": [], "lastMove": null, "pendingMove": null},
      "supported": true, "allowedStepProviders": ["claude", "codex", "cursor", "opencode", "copilot"],
      "canFallFromCurrent": true, "limitedNow": {"resetAt": null}, "notes": ["A note."],
      "supportedTriggers": ["usage_limit", "overloaded", "model_unavailable", "budget", "access", "cli_missing"],
      "detectableTriggers": ["usage_limit", "overloaded"],
      "somethingNew": {"x": 1}
    }
    """#
    let view = try JSONDecoder().decode(AgentChatFallbackChainView.self, from: Data(current.utf8))
    let chain = try XCTUnwrap(view.fallbackChain)
    // The step with no model is dropped; an unknown account rule reads as none.
    XCTAssertEqual(chain.steps.map(\.modelId), ["openai/gpt-5.5", "anthropic/claude-opus-5", "anthropic/claude-haiku-5", "cursor/composer-2"])
    XCTAssertEqual(chain.steps[0].reasoningEffort, "high")
    XCTAssertEqual(chain.steps[1].account, .account(instanceId: "claude-2"))
    XCTAssertEqual(chain.steps[1].accountLabel, "work@example.com")
    XCTAssertEqual(chain.steps[2].account, .mostRoom)
    XCTAssertNil(chain.steps[3].account)
    XCTAssertEqual(chain.end, "stop")
    XCTAssertTrue(chain.returnWhenReset)
    // Known values only, in table order, with the usage limit always on.
    XCTAssertEqual(chain.triggers, [.usageLimit, .overloaded, .access])
    XCTAssertEqual(view.activeStepIndex, 1)
    XCTAssertEqual(view.fallbackChainState?.origin?.label, "Claude Sonnet 5")
    XCTAssertTrue(view.limitedNow)
    XCTAssertEqual(view.supportedTriggers, AgentChatFallbackTrigger.allCases)
    XCTAssertEqual(view.detectableTriggers, [.usageLimit, .overloaded])

    // A brain from before triggers: no triggers anywhere, so the page hides
    // the toggles and the chain moves on at a usage limit only.
    let older = #"""
    {
      "sessionId": "cto-1", "provider": "codex", "modelId": null,
      "fallbackChain": {"steps": [{"modelId": "anthropic/claude-sonnet-5", "provider": "claude"}], "end": "wait", "returnWhenReset": false, "updatedAt": "2026-11-30T09:00:00.000Z"},
      "fallbackChainState": null, "supported": true, "canFallFromCurrent": true, "limitedNow": null, "notes": []
    }
    """#
    let old = try JSONDecoder().decode(AgentChatFallbackChainView.self, from: Data(older.utf8))
    XCTAssertEqual(old.fallbackChain?.triggers, [.usageLimit])
    XCTAssertEqual(old.fallbackChain?.end, "wait")
    XCTAssertNil(old.supportedTriggers)
    XCTAssertNil(old.detectableTriggers)
    XCTAssertNil(old.activeStepIndex)
    XCTAssertFalse(old.limitedNow)
    XCTAssertNil(old.allowedStepProviders)

    // No chain, and a chat that cannot carry one.
    let unsupported = #"{"sessionId": "sub-1", "provider": "claude", "fallbackChain": {"steps": []}, "supported": false, "unsupportedReason": "A subagent chat does not use a fallback chain."}"#
    let none = try JSONDecoder().decode(AgentChatFallbackChainView.self, from: Data(unsupported.utf8))
    XCTAssertNil(none.fallbackChain)
    XCTAssertFalse(none.supported)
    XCTAssertEqual(none.unsupportedReason, "A subagent chat does not use a fallback chain.")
  }

  /// `chat.setFallbackChain`'s payload: `chain: null` clears it (the host
  /// refuses a missing key), and triggers go only when the brain lists them.
  func testSetFallbackChainRequestEncodesClearAndTriggers() throws {
    func json(_ request: AgentChatSetFallbackChainRequest) throws -> [String: Any] {
      try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
    }
    let cleared = try json(AgentChatSetFallbackChainRequest(sessionId: "cto-1", chain: nil))
    XCTAssertEqual(cleared["sessionId"] as? String, "cto-1")
    XCTAssertTrue(cleared.keys.contains("chain"))
    XCTAssertTrue(cleared["chain"] is NSNull)

    let step = AgentChatFallbackStepInput(modelId: "anthropic/claude-opus-5", reasoningEffort: nil, account: .account(instanceId: "claude-2"))
    let olderBrain = try json(AgentChatSetFallbackChainRequest(
      sessionId: "cto-1",
      chain: AgentChatFallbackChainInput(steps: [step], end: "stop", returnWhenReset: true, triggers: nil)
    ))
    let chain = try XCTUnwrap(olderBrain["chain"] as? [String: Any])
    XCTAssertFalse(chain.keys.contains("triggers"))
    XCTAssertEqual(chain["end"] as? String, "stop")
    XCTAssertEqual(chain["returnWhenReset"] as? Bool, true)
    let sentStep = try XCTUnwrap((chain["steps"] as? [[String: Any]])?.first)
    XCTAssertEqual(sentStep["modelId"] as? String, "anthropic/claude-opus-5")
    XCTAssertFalse(sentStep.keys.contains("reasoningEffort"))
    XCTAssertEqual(sentStep["account"] as? [String: String], ["kind": "account", "instanceId": "claude-2"])

    let mostRoom = AgentChatFallbackStepInput(modelId: "openai/gpt-5.5", reasoningEffort: "high", account: .mostRoom)
    let current = try json(AgentChatSetFallbackChainRequest(
      sessionId: "cto-1",
      chain: AgentChatFallbackChainInput(steps: [mostRoom], end: "wait", returnWhenReset: false, triggers: ["usage_limit", "overloaded"])
    ))
    let currentChain = try XCTUnwrap(current["chain"] as? [String: Any])
    XCTAssertEqual(currentChain["triggers"] as? [String], ["usage_limit", "overloaded"])
    XCTAssertEqual((currentChain["steps"] as? [[String: Any]])?.first?["account"] as? [String: String], ["kind": "most_room"])
  }

  /// A brain from before fallback chains lists neither command. The phone
  /// shows the chain as unavailable and never sends, or queues, either call.
  @MainActor
  func testFallbackChainIsUnavailableAndUnsentWhenBrainOmitsCommands() async throws {
    let service = SyncService(database: makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.send",
            "policy": ["viewerAllowed": true, "queueable": true],
          ]],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()

    XCTAssertEqual(service.hostCompatibilityMode, .full)
    do {
      _ = try await service.getChatFallbackChain(sessionId: "cto-1")
      XCTFail("An unadvertised chain read must be refused before transport")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
      XCTAssertEqual(error.localizedDescription, SyncService.fallbackChainNeedsUpdateMessage)
    }
    do {
      _ = try await service.setChatFallbackChain(sessionId: "cto-1", chain: nil)
      XCTFail("An unadvertised chain save must be refused before transport")
    } catch {
      XCTAssertEqual((error as NSError).code, 15)
    }
    XCTAssertTrue(service.pendingOperationsForTesting().isEmpty)
  }

  @MainActor
  func testMobileGithubDetailStaysGatedWhenCompatibleHostOmitsAction() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "prs.getGitHubSnapshot",
            "policy": ["viewerAllowed": true, "queueable": false],
          ]],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "limited",
          "requiredActions": ["prs.getMobileGithubDetail"],
          "missingActions": ["prs.getMobileGithubDetail"],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .limited)
    XCTAssertEqual(service.hostCompatibilityMissingActions, ["prs.getMobileGithubDetail"])
    XCTAssertFalse(service.supportsRemoteAction("prs.getMobileGithubDetail"))
    do {
      _ = try await service.fetchPrMobileGithubDetail(
        repoOwner: "arul28",
        repoName: "ADE",
        githubPrNumber: 849
      )
      XCTFail("An advertised host without the action must reject aggregate PR detail before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 17)
      XCTAssertEqual(nsError.userInfo["ADEErrorCode"] as? String, "unsupported_action")
    }
  }

  /// The Refresh path must send `force`, and only the Refresh path. The host
  /// reads it by identity to bypass the account fan-out's rate floor; dropping
  /// it fails silently (throttled, stale numbers, no error), so the argument
  /// dictionary is asserted directly.
  func testAdeUsageStatsCommandArgsCarryForceOnlyForExplicitRefresh() {
    let normal = adeUsageStatsCommandArgs(preset: "30d", force: false)
    XCTAssertEqual(normal["preset"] as? String, "30d")
    XCTAssertNil(normal["force"])
    // Mobile never pins a scope: the host normalizes an absent scope to
    // "machine", while an explicit value would hard-fail older brains.
    XCTAssertNil(normal["scope"])

    let refreshed = adeUsageStatsCommandArgs(preset: "today", force: true)
    XCTAssertEqual(refreshed["preset"] as? String, "today")
    XCTAssertEqual(refreshed["force"] as? Bool, true)
  }

  func testMobileAdeUsageStatsDecodesPayloadWithoutNewOptionalBreakdowns() throws {
    let json = """
    {
      "generatedAt": "2026-07-09T12:00:00.000Z",
      "summary": {
        "totalTokens": 42,
        "chatSessions": 2
      },
      "daily": [
        {
          "date": "2026-07-09",
          "inputTokens": 12,
          "outputTokens": 30,
          "insertions": 7,
          "deletions": 3,
          "filesChanged": 1,
          "sessions": 2
        }
      ]
    }
    """

    let stats = try JSONDecoder().decode(MobileAdeUsageStats.self, from: Data(json.utf8))

    XCTAssertEqual(stats.generatedAt, "2026-07-09T12:00:00.000Z")
    XCTAssertEqual(stats.summary.totalTokens, 42)
    XCTAssertEqual(stats.daily.first?.totalTokens, nil)
    XCTAssertEqual(stats.daily.first?.inputTokens, 12)
    XCTAssertNil(stats.summary.totalInteractions)
    XCTAssertNil(stats.clients)
    XCTAssertNil(stats.freshness)
    XCTAssertNil(stats.daily.first?.cachedTokens)
    XCTAssertNil(stats.scope)
    XCTAssertNil(stats.githubActivity)
    XCTAssertNil(stats.localActivity)
    XCTAssertNil(stats.providers)
  }

  func testMobileAdeUsageStatsDecodesNewOptionalBreakdowns() throws {
    let json = """
    {
      "generatedAt": "2026-07-10T12:00:00.000Z",
      "scope": "project",
      "summary": { "totalTokens": 100, "currentStreakDays": 6, "activeDays": 4 },
      "daily": [
        {
          "date": "2026-07-10",
          "inputTokens": 40,
          "outputTokens": 20,
          "cachedTokens": 15,
          "insertions": 30,
          "deletions": 5,
          "sessions": 2,
          "githubCommits": 3,
          "githubPrs": 1,
          "githubAdditions": 88,
          "githubDeletions": 9
        }
      ],
      "githubActivity": { "commits": 12, "prsMerged": 4, "prAdditions": 500, "prDeletions": 60 },
      "localActivity": { "commits": 7, "prLandings": 2, "insertions": 300, "deletions": 40 },
      "providers": [
        { "provider": "claude", "totalTokens": 80, "estimation": "exact", "scopeSupported": true, "adeOriginatedTokens": 70, "externalTokens": 10 },
        { "provider": 42 },
        { "provider": "cursor", "totalTokens": 20, "estimation": "chars", "scopeSupported": false }
      ]
    }
    """

    let stats = try JSONDecoder().decode(MobileAdeUsageStats.self, from: Data(json.utf8))

    XCTAssertEqual(stats.scope, "project")
    XCTAssertEqual(stats.daily.first?.cachedTokens, 15)
    XCTAssertEqual(stats.daily.first?.githubCommits, 3)
    XCTAssertEqual(stats.daily.first?.githubAdditions, 88)
    XCTAssertEqual(stats.githubActivity?.prsMerged, 4)
    XCTAssertEqual(stats.localActivity?.prLandings, 2)
    // The malformed middle provider entry is dropped, the valid ones survive.
    XCTAssertEqual(stats.providers?.count, 2)
    XCTAssertEqual(stats.providers?.first?.provider, "claude")
    XCTAssertEqual(stats.providers?.first?.adeOriginatedTokens, 70)
    XCTAssertEqual(stats.providers?.last?.estimation, "chars")
    XCTAssertEqual(stats.providers?.last?.scopeSupported, false)
  }

  /// The per-day provider split and the rate-card fields are the two additions
  /// this release makes to the usage contract. Both decode to nil silently on a
  /// mismatch — the page would just render a combined chart and no rates line —
  /// so the wire shape is asserted directly.
  func testMobileAdeUsageStatsDecodesPerProviderDailySplitAndPricingSource() throws {
    let json = """
    {
      "generatedAt": "2026-08-10T12:00:00.000Z",
      "summary": { "totalTokens": 300 },
      "pricingUpdatedAt": "2026-08-10T11:00:00.000Z",
      "daily": [
        {
          "date": "2026-08-10",
          "totalTokens": 300,
          "byProvider": {
            "claude": { "totalTokens": 200, "costUsd": 1.25 },
            "codex": { "totalTokens": 100 }
          }
        }
      ],
      "providers": [
        { "provider": "claude", "totalTokens": 200, "rangeCostUsd": 1.25, "pricingSource": "list" },
        { "provider": "codex", "totalTokens": 100, "pricingSource": "fallback" }
      ]
    }
    """

    let stats = try JSONDecoder().decode(MobileAdeUsageStats.self, from: Data(json.utf8))

    XCTAssertEqual(stats.pricingUpdatedAt, "2026-08-10T11:00:00.000Z")
    XCTAssertEqual(stats.daily.first?.byProvider?["claude"]?.totalTokens, 200)
    XCTAssertEqual(stats.daily.first?.byProvider?["claude"]?.costUsd, 1.25)
    XCTAssertEqual(stats.daily.first?.byProvider?["codex"]?.totalTokens, 100)
    // A partially-populated entry keeps the day rather than dropping it.
    XCTAssertNil(stats.daily.first?.byProvider?["codex"]?.costUsd)
    XCTAssertEqual(stats.providers?.first?.pricingSource, "list")
    XCTAssertEqual(stats.providers?.last?.pricingSource, "fallback")
  }

  func testMobileUsageQuotaSnapshotDecodesSourceFreshnessAndUnknownFields() throws {
    let json = """
    {
      "windows": [{
        "provider": "claude",
        "windowType": "five_hour",
        "percentUsed": 27.5,
        "resetsAt": "2026-07-10T19:00:00.000Z",
        "resetsInMs": 3600000,
        "windowDurationMs": 18000000,
        "futureField": true
      }],
      "providerStatus": {
        "claude": {
          "state": "stale",
          "source": "oauth",
          "updatedAt": "2026-07-10T17:00:00.000Z",
          "lastAttemptAt": "2026-07-10T18:00:00.000Z",
          "errorKind": "rate_limited",
          "nextRetryAt": "2026-07-10T18:05:00.000Z",
          "message": "Showing last reading"
        }
      },
      "lastPolledAt": "2026-07-10T18:00:00.000Z",
      "errors": ["claude: API returned 429"],
      "pacing": { "status": "on-track" },
      "revision": { "producerId": "brain-1", "seq": 12 }
    }
    """

    let snapshot = try JSONDecoder().decode(MobileUsageQuotaSnapshot.self, from: Data(json.utf8))

    XCTAssertEqual(snapshot.windows.first?.percentUsed, 27.5)
    XCTAssertEqual(snapshot.providerStatus?["claude"]?.source, "oauth")
    XCTAssertEqual(snapshot.providerStatus?["claude"]?.errorKind, "rate_limited")
    XCTAssertEqual(snapshot.errors, ["claude: API returned 429"])
  }

  @MainActor
  func testFetchAdeUsageStatsRejectsLegacyHostBeforeTransport() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
      ],
    ])

    do {
      _ = try await service.fetchAdeUsageStats(preset: "7d")
      XCTFail("A legacy host must reject usage stats before attempting transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 17)
      XCTAssertEqual(nsError.userInfo["ADEErrorCode"] as? String, "unsupported_action")
    }
  }

  @MainActor
  func testFetchUsageQuotaRejectsLegacyHostBeforeTransport() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
      ],
    ])

    do {
      _ = try await service.fetchUsageQuotaSnapshot(refresh: true)
      XCTFail("A legacy host must reject usage quota before attempting transport")
    } catch {
      XCTAssertEqual((error as NSError).userInfo["ADEErrorCode"] as? String, "unsupported_action")
    }
  }

  @MainActor
  func testFetchUsageQuotaRejectsAdvertisedHostWithoutUsageActionBeforeTransport() async throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.send",
            "policy": ["viewerAllowed": true],
          ]],
        ],
        "mobileCompatibility": [
          "contractVersion": 1,
          "mode": "full",
          "requiredActions": ["chat.send"],
          "missingActions": [],
        ],
      ],
    ])

    XCTAssertEqual(service.hostCompatibilityMode, .full)
    XCTAssertFalse(service.supportsRemoteAction("usage.refreshQuota"))
    do {
      _ = try await service.fetchUsageQuotaSnapshot(refresh: true)
      XCTFail("A host without the usage action must reject quota refresh before transport")
    } catch {
      let nsError = error as NSError
      XCTAssertEqual(nsError.domain, "ADE")
      XCTAssertEqual(nsError.code, 17)
      XCTAssertEqual(nsError.userInfo["ADEErrorCode"] as? String, "unsupported_action")
    }
  }

  @MainActor
  func testImageAttachmentCapabilityRequiresAdvertisedTempSaveAction() throws {
    let legacyDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { legacyDatabase.close() }
    let legacyService = SyncService(database: legacyDatabase)
    try legacyService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-legacy",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "work.startCliSession",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])

    XCTAssertFalse(legacyService.supportsRemoteAction("chat.saveTempAttachment"))
    XCTAssertFalse(legacyService.supportsViewerRemoteAction("chat.saveTempAttachment"))

    let deniedDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { deniedDatabase.close() }
    let deniedService = SyncService(database: deniedDatabase)
    try deniedService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-denied",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.saveTempAttachment",
            "policy": ["viewerAllowed": false],
          ]],
        ],
      ],
    ])

    XCTAssertTrue(deniedService.supportsRemoteAction("chat.saveTempAttachment"))
    XCTAssertFalse(deniedService.supportsViewerRemoteAction("chat.saveTempAttachment"))

    let supportedDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { supportedDatabase.close() }
    let supportedService = SyncService(database: supportedDatabase)
    try supportedService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-current",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.saveTempAttachment",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])

    XCTAssertTrue(supportedService.supportsRemoteAction("chat.saveTempAttachment"))
    XCTAssertTrue(supportedService.supportsViewerRemoteAction("chat.saveTempAttachment"))
  }

  @MainActor
  func testSpawnKindUpdateRequiresAdvertisedSetSpawnKindAction() throws {
    let legacyDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { legacyDatabase.close() }
    let legacyService = SyncService(database: legacyDatabase)
    try legacyService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-legacy",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.updateSession",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])
    XCTAssertTrue(legacyService.supportsRemoteAction("chat.updateSession"))
    XCTAssertFalse(legacyService.supportsSpawnKindUpdate)

    let supportedDatabase = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { supportedDatabase.close() }
    let supportedService = SyncService(database: supportedDatabase)
    try supportedService.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-current",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "chat.setSpawnKind",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])
    XCTAssertTrue(supportedService.supportsSpawnKindUpdate)
  }

  @MainActor
  func testPersonalChatsStayLocallyActionGatedOnPartialHost() throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": false,
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "personalChats.list",
            "scope": "runtime",
            "policy": [
              "viewerAllowed": true,
              "queueable": false,
            ],
          ]],
        ],
      ],
    ])

    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.hostCompatibilityMode, .limited)
    XCTAssertTrue(service.supportsPersonalChats)
    XCTAssertTrue(service.supportsRemoteAction("personalChats.list"))
    XCTAssertFalse(service.supportsRemoteAction("personalChats.create"))
    XCTAssertFalse(service.canInvokeRemoteAction("personalChats.create"))
  }

  @MainActor
  func testSyncServiceRejectsMismatchedHelloBeforeApplyingProjectCatalog() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.seedRemoteProjectCatalogForTesting([
      MobileProjectSummary(
        id: "old-host-project",
        displayName: "Old Host",
        rootPath: "/tmp/old-host",
        defaultBaseRef: "main",
        lastOpenedAt: "2026-04-22T01:00:00.000Z",
        laneCount: 1,
        isAvailable: true,
        isCached: false
      ),
    ])
    XCTAssertThrowsError(
      try service.applyHelloPayloadForTesting(
        [
          "brain": [
            "deviceId": "host-b",
            "deviceName": "Other Mac",
          ],
          "features": [
            "projectCatalog": true,
          ],
          "projects": [[
            "id": "wrong-host-project",
            "displayName": "Wrong Host",
            "rootPath": "/tmp/wrong-host",
            "defaultBaseRef": "main",
            "lastOpenedAt": "2026-04-22T02:00:00.000Z",
            "laneCount": 1,
            "isAvailable": true,
            "isCached": false,
          ]],
        ],
        expectedHostIdentity: "host-a"
      )
    )
    XCTAssertFalse(service.projects.contains { $0.id == "wrong-host-project" })
    XCTAssertFalse(service.projects.contains { $0.id == "old-host-project" })
  }

  @MainActor
  func testSyncServiceClearsStaleCachedSelectionUntilUserChoosesRemoteProject() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let activeProjectHostIdentityKey = "ade.sync.activeProjectHostIdentity"
    UserDefaults.standard.set("old-project", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/old-project", forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("host-old", forKey: activeProjectHostIdentityKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      UserDefaults.standard.removeObject(forKey: activeProjectHostIdentityKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('old-project', '/tmp/old-project', 'Old Project', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let service = SyncService(database: database)
    XCTAssertEqual(service.activeProjectId, "old-project")

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-new",
        "deviceName": "New Mac",
      ],
      "features": [
        "projectCatalog": true,
      ],
      "projects": [[
        "id": "new-project",
        "displayName": "New Project",
        "rootPath": "/tmp/new-project",
        "defaultBaseRef": "main",
        "lastOpenedAt": "2026-04-22T02:00:00.000Z",
        "laneCount": 2,
        "isAvailable": true,
        "isCached": false,
      ]],
    ])

    XCTAssertNil(service.activeProjectId)
    XCTAssertNil(service.activeProjectRootPath)
    XCTAssertNotEqual(database.currentProjectId(), "new-project")
    XCTAssertTrue(service.shouldShowProjectHub)
    XCTAssertTrue(service.projects.contains { $0.id == "new-project" })

    database.close()
  }

  @MainActor
  func testSyncServiceClearsMatchingProjectIdWhenMachineIdentityChanges() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let activeProjectHostIdentityKey = "ade.sync.activeProjectHostIdentity"
    UserDefaults.standard.set("project-1", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/project-one", forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("host-old", forKey: activeProjectHostIdentityKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      UserDefaults.standard.removeObject(forKey: activeProjectHostIdentityKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let service = SyncService(database: database)
    XCTAssertEqual(service.activeProjectId, "project-1")

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-new",
        "deviceName": "New Mac",
      ],
      "features": [
        "projectCatalog": true,
      ],
      "projects": [[
        "id": "project-1",
        "displayName": "Project One",
        "rootPath": "/tmp/project-one",
        "defaultBaseRef": "main",
        "lastOpenedAt": "2026-04-22T02:00:00.000Z",
        "laneCount": 2,
        "isAvailable": true,
        "isCached": false,
      ]],
    ])

    XCTAssertNil(service.activeProjectId)
    XCTAssertNil(service.activeProjectRootPath)
    XCTAssertTrue(service.shouldShowProjectHub)
    XCTAssertTrue(service.projects.contains { $0.id == "project-1" })

    database.close()
  }

  @MainActor
  func testSyncServiceAdoptsRuntimeProjectIdForCachedRootOnSameMachine() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let activeProjectHostIdentityKey = "ade.sync.activeProjectHostIdentity"
    UserDefaults.standard.set("old-project", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/project-one", forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("host-1", forKey: activeProjectHostIdentityKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      UserDefaults.standard.removeObject(forKey: activeProjectHostIdentityKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('old-project', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let service = SyncService(database: database)
    XCTAssertEqual(service.activeProjectId, "old-project")

    try service.applyHelloPayloadForTesting([
      "brain": [
        "deviceId": "host-1",
        "deviceName": "Mac Studio",
      ],
      "features": [
        "projectCatalog": true,
      ],
      "projects": [[
        "id": "runtime-project",
        "displayName": "Project One",
        "rootPath": "/tmp/project-one/",
        "defaultBaseRef": "main",
        "lastOpenedAt": "2026-04-22T02:00:00.000Z",
        "laneCount": 2,
        "isAvailable": true,
        "isCached": false,
      ]],
    ])

    XCTAssertEqual(service.activeProjectId, "runtime-project")
    XCTAssertEqual(service.activeProjectRootPath, "/tmp/project-one")
    XCTAssertEqual(database.currentProjectId(), "runtime-project")
    XCTAssertEqual(service.projects.map(\.id), ["runtime-project"])
    XCTAssertTrue(service.shouldShowProjectHub)

    database.close()
  }

  @MainActor
  func testSyncServiceAdoptsRemoteProjectIdWhenStaleCachedDuplicateStillExists() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let activeProjectHostIdentityKey = "ade.sync.activeProjectHostIdentity"
    UserDefaults.standard.set("stale-project", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/project-one", forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("host-1", forKey: activeProjectHostIdentityKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      UserDefaults.standard.removeObject(forKey: activeProjectHostIdentityKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('runtime-project', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T02:00:00.000Z'),
        ('stale-project', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let service = SyncService(database: database)
    XCTAssertEqual(service.activeProjectId, "stale-project")

    service.seedRemoteProjectCatalogForTesting([
      MobileProjectSummary(
        id: "runtime-project",
        displayName: "Project One",
        rootPath: "/tmp/project-one/",
        defaultBaseRef: "main",
        lastOpenedAt: "2026-04-22T02:00:00.000Z",
        laneCount: 2,
        isAvailable: true,
        isCached: true
      ),
    ])

    XCTAssertEqual(service.activeProjectId, "runtime-project")
    XCTAssertEqual(service.activeProjectRootPath, "/tmp/project-one")
    XCTAssertEqual(database.currentProjectId(), "runtime-project")

    database.close()
  }

  /// The machine's project id for a checkout the phone has cached under its
  /// own id: once adopted, a plain catalog refresh (the one every changeset
  /// runs) must keep it. Mapping it back re-keyed the project on every
  /// connect, and each flip cancelled the hydration in flight.
  @MainActor
  func testSyncServiceKeepsAdoptedRemoteProjectIdAcrossCatalogRefreshes() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let activeProjectHostIdentityKey = "ade.sync.activeProjectHostIdentity"
    UserDefaults.standard.set("cached-project", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/project-two", forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("host-1", forKey: activeProjectHostIdentityKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      UserDefaults.standard.removeObject(forKey: activeProjectHostIdentityKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('cached-project', '/tmp/project-two', 'Project Two', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z');
    """)
    let service = SyncService(database: database)
    XCTAssertEqual(service.activeProjectId, "cached-project")

    service.seedRemoteProjectCatalogForTesting([
      MobileProjectSummary(
        id: "runtime-project",
        displayName: "Project Two",
        rootPath: "/tmp/project-two",
        defaultBaseRef: "main",
        lastOpenedAt: "2026-04-22T02:00:00.000Z",
        laneCount: 3,
        isAvailable: true,
        isCached: false
      ),
    ])
    XCTAssertEqual(service.activeProjectId, "runtime-project")

    service.refreshProjectCatalog()
    service.refreshProjectCatalog()

    XCTAssertEqual(service.activeProjectId, "runtime-project")
    XCTAssertEqual(service.activeProjectRootPath, "/tmp/project-two")
    XCTAssertEqual(service.projects.filter { $0.rootPath == "/tmp/project-two" }.map(\.id), ["runtime-project"])

    database.close()
  }

  @MainActor
  func testSyncServiceSeedsRuntimeProjectRowBeforeHydration() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "runtime-project", rootPath: "/tmp/project-one/")
    service.seedRemoteProjectCatalogForTesting([
      MobileProjectSummary(
        id: "runtime-project",
        displayName: "Project One",
        rootPath: "/tmp/project-one/",
        defaultBaseRef: "main",
        lastOpenedAt: "2026-04-22T02:00:00.000Z",
        laneCount: 2,
        isAvailable: true,
        isCached: false
      ),
    ])

    XCTAssertFalse(database.hasProject(id: "runtime-project"))
    XCTAssertEqual(database.currentDbVersion(), 0)

    try service.ensureActiveProjectCacheRowForTesting()

    XCTAssertTrue(database.hasProject(id: "runtime-project"))
    XCTAssertEqual(database.currentDbVersion(), 0)
    XCTAssertEqual(database.listMobileProjects().first?.rootPath, "/tmp/project-one")
    XCTAssertEqual(service.projects.first?.id, "runtime-project")
    XCTAssertTrue(service.projects.first?.isCached == true)

    database.close()
  }

  func testDatabaseFindsProofArtifactsAcrossDuplicateProjectRootIds() throws {
    let database = makeControllerHydrationDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      create table if not exists computer_use_artifacts (
        id text primary key,
        project_id text not null,
        artifact_kind text not null,
        backend_style text not null,
        backend_name text not null,
        source_tool_name text,
        original_type text,
        title text not null,
        description text,
        uri text not null,
        storage_kind text not null,
        mime_type text,
        metadata_json text not null default '{}',
        lane_id text,
        created_at text not null
      );
      create table if not exists computer_use_artifact_links (
        id text primary key,
        artifact_id text not null,
        project_id text not null,
        owner_kind text not null,
        owner_id text not null,
        relation text not null default 'attached_to',
        metadata_json text,
        created_at text not null
      );
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('cached-project', '/tmp/project-one', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T01:00:00.000Z'),
        ('runtime-project', '/tmp/project-one/', 'Project One', 'main', '2026-04-22T00:00:00.000Z', '2026-04-22T02:00:00.000Z');
      insert into computer_use_artifacts (
        id, project_id, artifact_kind, backend_style, backend_name, source_tool_name, original_type,
        title, description, uri, storage_kind, mime_type, metadata_json, lane_id, created_at
      ) values (
        'artifact-1', 'runtime-project', 'screenshot', 'manual', 'ade-cli', 'proof attach', 'screenshot',
        'Runtime proof', 'Attached while the runtime project id was canonical', 'ade-artifact://project/proof.png',
        'file', 'image/png', '{}', 'lane-proof', '2026-04-22T02:05:00.000Z'
      );
      insert into computer_use_artifact_links (
        id, artifact_id, project_id, owner_kind, owner_id, relation, metadata_json, created_at
      ) values (
        'link-1', 'artifact-1', 'runtime-project', 'chat_session', 'chat-1', 'attached_to', null, '2026-04-22T02:05:00.000Z'
      );
    """)
    database.setActiveProjectId("cached-project")

    let artifacts = database.fetchComputerUseArtifacts(ownerKind: "chat_session", ownerId: "chat-1")

    XCTAssertEqual(artifacts.map(\.id), ["artifact-1"])
    XCTAssertEqual(artifacts.first?.title, "Runtime proof")
    XCTAssertEqual(artifacts.first?.laneId, "lane-proof")

    database.close()
  }

  func testDatabasePersistsStableSiteIdAcrossReopen() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    let firstSiteId = database.localSiteId()
    database.close()

    let reopened = makeDatabase(baseURL: baseURL)
    XCTAssertNil(reopened.initializationError)
    XCTAssertEqual(reopened.localSiteId(), firstSiteId)
    reopened.close()
  }

  /// A second id in one run makes one phone sync as two phones.
  func testDatabaseKeepsOneSiteIdWhileItsFileFails() throws {
    let baseURL = makeTemporaryDirectory()
    let secretsURL = baseURL.appendingPathComponent("ADE/secrets")
    try FileManager.default.createDirectory(at: secretsURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    // A plain file where the folder must be: the id cannot be written.
    try Data().write(to: secretsURL)
    let database = makeDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    let siteId = database.localSiteId()
    XCTAssertEqual(database.localSiteId(), siteId)

    try FileManager.default.removeItem(at: secretsURL)
    XCTAssertEqual(database.localSiteId(), siteId)
    database.close()

    let reopened = makeDatabase(baseURL: baseURL)
    XCTAssertEqual(reopened.localSiteId(), siteId)
    // The file is gone after a good read.
    try FileManager.default.removeItem(at: secretsURL)
    XCTAssertEqual(reopened.localSiteId(), siteId)
    try reopened.resetReplica()
    XCTAssertNotEqual(reopened.localSiteId(), siteId)
    reopened.close()
  }

  @MainActor
  func testSyncServicePersistsOutboundCursorAcrossRestart() throws {
    let outboundCursorKey = "ade.sync.outboundSyncCursors"
    let pendingOutboundChangesetsKey = "ade.sync.pendingOutboundChangesets"
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: outboundCursorKey)
    UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: outboundCursorKey)
      UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project-one', 'Project One', 'main', '2026-03-15T00:00:00.000Z', '2026-03-15T00:00:00.000Z'
      )
    """)

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    let initialCursor = service.outboundLocalDbVersionForTesting()

    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path, parent_lane_id, status, created_at, archived_at
      ) values (
        'lane-restart', 'project-1', 'Restart proof', null, 'worktree', 'origin/main', 'feature/restart', '/tmp/restart', null, 'active', '2026-03-15T00:00:00.000Z', null
      )
    """)
    let pendingLocalVersion = database.currentDbVersion()
    XCTAssertGreaterThan(pendingLocalVersion, initialCursor)

    database.close()
    let databaseBeforeAck = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    let restartedBeforeAck = SyncService(database: databaseBeforeAck)
    restartedBeforeAck.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    XCTAssertEqual(restartedBeforeAck.outboundLocalDbVersionForTesting(), initialCursor)

    restartedBeforeAck.advanceOutboundCursorForTesting(to: pendingLocalVersion)
    databaseBeforeAck.close()
    let databaseAfterAck = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    let restartedAfterAck = SyncService(database: databaseAfterAck)
    restartedAfterAck.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    XCTAssertEqual(restartedAfterAck.outboundLocalDbVersionForTesting(), pendingLocalVersion)

    databaseAfterAck.close()
  }

  @MainActor
  func testSyncServiceDoesNotAdvertiseUnackedPhoneChangesAsRemoteDbVersion() async throws {
    let outboundCursorKey = "ade.sync.outboundSyncCursors"
    let pendingOutboundChangesetsKey = "ade.sync.pendingOutboundChangesets"
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: outboundCursorKey)
    UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: outboundCursorKey)
      UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project-one', 'Project One', 'main', '2026-03-15T00:00:00.000Z', '2026-03-15T00:00:00.000Z'
      )
    """)

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    service.setLatestRemoteDbVersionForTesting(0)
    let initialCursor = service.outboundLocalDbVersionForTesting()

    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path, parent_lane_id, status, created_at, archived_at
      ) values (
        'lane-unacked', 'project-1', 'Unacked proof', null, 'worktree', 'origin/main', 'feature/unacked', '/tmp/unacked', null, 'active', '2026-03-15T00:00:00.000Z', null
      )
    """)

    let pendingStaged = await service.stageNextOutboundChangesetForTesting()
    let pending = try XCTUnwrap(pendingStaged)
    XCTAssertGreaterThan(pending.toDbVersion, initialCursor)
    XCTAssertEqual(service.outboundLocalDbVersionForTesting(), initialCursor)
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 0)
    XCTAssertEqual(service.currentPeerDbVersionForTesting(), 0)

    database.close()
  }

  @MainActor
  func testSyncServiceRewindowsUnacknowledgedPhoneChangesWithoutDroppingSocketOrCursor() async throws {
    let outboundCursorKey = "ade.sync.outboundSyncCursors"
    let pendingOutboundChangesetsKey = "ade.sync.pendingOutboundChangesets"
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    for key in [outboundCursorKey, pendingOutboundChangesetsKey, activeProjectIdKey, activeProjectRootPathKey] {
      UserDefaults.standard.removeObject(forKey: key)
    }
    defer {
      for key in [outboundCursorKey, pendingOutboundChangesetsKey, activeProjectIdKey, activeProjectRootPathKey] {
        UserDefaults.standard.removeObject(forKey: key)
      }
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-rewindow', '/tmp/project-rewindow', 'Project Rewindow', 'main',
        '2026-07-21T00:00:00.000Z', '2026-07-21T00:00:00.000Z'
      )
    """)

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-rewindow", rootPath: "/tmp/project-rewindow")
    service.configureConnectedTransportForTesting()
    let initialCursor = service.outboundLocalDbVersionForTesting()
    let generation = service.connectionGenerationForTesting()
    defer {
      service.disconnect(clearCredentials: false)
      database.close()
    }

    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref,
        worktree_path, parent_lane_id, status, created_at, archived_at
      ) values (
        'lane-rewindow', 'project-rewindow', 'Rewindow proof', null, 'worktree',
        'origin/main', 'feature/rewindow', '/tmp/rewindow', null, 'active',
        '2026-07-21T00:00:00.000Z', null
      )
    """)

    let originalStaged = await service.stageNextOutboundChangesetForTesting()
    let original = try XCTUnwrap(originalStaged)
    service.scheduleOutboundChangesetRecoveryForTesting(now: 100)

    let window = service.outboundChangesetRecoveryWindowForTesting()
    XCTAssertEqual(window.level, 1)
    XCTAssertEqual(window.rowLimit, 32)
    XCTAssertEqual(window.byteLimit, 32 * 1_024)
    XCTAssertEqual(window.retryAt, 101)
    XCTAssertFalse(service.hasPendingOutboundChangesetForTesting())
    XCTAssertEqual(service.outboundLocalDbVersionForTesting(), initialCursor)
    XCTAssertEqual(service.connectionGenerationForTesting(), generation)
    XCTAssertEqual(service.connectionState, .connected)

    let rebuiltStaged = await service.stageNextOutboundChangesetForTesting()
    let rebuilt = try XCTUnwrap(rebuiltStaged)
    XCTAssertNotEqual(rebuilt.batchId, original.batchId)
    XCTAssertEqual(rebuilt.fromDbVersion, original.fromDbVersion)
    XCTAssertLessThanOrEqual(rebuilt.toDbVersion, original.toDbVersion)
    XCTAssertEqual(service.outboundLocalDbVersionForTesting(), initialCursor)
  }

  @MainActor
  func testSyncServicePreservesPendingOutboundChangesetAcrossProjectSwitch() throws {
    let outboundCursorKey = "ade.sync.outboundSyncCursors"
    let pendingOutboundChangesetsKey = "ade.sync.pendingOutboundChangesets"
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    UserDefaults.standard.removeObject(forKey: outboundCursorKey)
    UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
    UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
    UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    defer {
      UserDefaults.standard.removeObject(forKey: outboundCursorKey)
      UserDefaults.standard.removeObject(forKey: pendingOutboundChangesetsKey)
      UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
    }

    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'Project One', 'main', '2026-03-15T00:00:00.000Z', '2026-03-15T00:00:00.000Z'),
        ('project-2', '/tmp/project-two', 'Project Two', 'main', '2026-03-15T00:00:00.000Z', '2026-03-15T00:00:00.000Z')
    """)

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    let initialCursor = service.outboundLocalDbVersionForTesting()

    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path, parent_lane_id, status, created_at, archived_at
      ) values (
        'lane-switch', 'project-1', 'Switch proof', null, 'worktree', 'origin/main', 'feature/switch', '/tmp/switch', null, 'active', '2026-03-15T00:00:00.000Z', null
      )
    """)
    let pendingLocalVersion = database.currentDbVersion()
    XCTAssertGreaterThan(pendingLocalVersion, initialCursor)

    service.setActiveProjectForTesting(projectId: "project-2", rootPath: "/tmp/project-two")
    XCTAssertEqual(service.outboundLocalDbVersionForTesting(), pendingLocalVersion)

    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    XCTAssertEqual(service.outboundLocalDbVersionForTesting(), initialCursor)

    service.advanceOutboundCursorForTesting(to: pendingLocalVersion)
    database.close()
    let databaseAfterAck = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    let restartedAfterAck = SyncService(database: databaseAfterAck)
    restartedAfterAck.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    XCTAssertEqual(restartedAfterAck.outboundLocalDbVersionForTesting(), pendingLocalVersion)

    databaseAfterAck.close()
  }

  func testDatabaseExportAndApplyChangesRoundTrip() throws {
    let source = makeDatabase(baseURL: makeTemporaryDirectory())
    let target = makeDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(source.initializationError)
    XCTAssertNil(target.initializationError)

    try source.executeSqlForTesting("""
      insert into lanes (
        id, name, description, lane_type, base_ref, branch_ref, worktree_path, parent_lane_id, created_at, archived_at
      ) values (
        'lane-1', 'Inbox', null, 'worktree', 'origin/main', 'feature/inbox', '/tmp/inbox', null, '2026-03-15T00:00:00.000Z', null
      )
    """)

    let changes = source.exportChangesSince(version: 0)
    XCTAssertFalse(changes.isEmpty)
    let lanePrimaryKeys = changes.filter { $0.table == "lanes" }.map(\.pk)
    XCTAssertFalse(lanePrimaryKeys.isEmpty)
    XCTAssertTrue(lanePrimaryKeys.allSatisfy { $0 == packedDesktopTextPrimaryKey("lane-1") })

    let result = try target.applyChanges(changes)
    XCTAssertGreaterThan(result.appliedCount, 0)

    let mirrored = target.fetchLanes(includeArchived: true)
    XCTAssertEqual(mirrored.count, 1)
    XCTAssertEqual(mirrored.first?.id, "lane-1")
    XCTAssertEqual(mirrored.first?.name, "Inbox")

    source.close()
    target.close()
  }

  func testDatabaseChangeLogPruneKeepsUnsentPhoneChangesAndStillConverges() throws {
    // ADE-IOS-1C: the change log only grew. Pruning must never drop a phone
    // change a host has not acknowledged, and a host resending a pruned row
    // must not roll the row back. `control` never prunes.
    let prunedURL = makeTemporaryDirectory()
    let controlURL = makeTemporaryDirectory()
    let pruned = DatabaseService(baseURL: prunedURL)
    let control = DatabaseService(baseURL: controlURL)
    XCTAssertNil(pruned.initializationError)
    XCTAssertNil(control.initializationError)

    let hostSite = "b00e9b92c864a27958669c1595fcb2c3"
    let hostPk = packedDesktopTextPrimaryKey("stash-host")
    func hostText(_ text: String, colVersion: Int, dbVersion: Int) -> CrsqlChangeRow {
      CrsqlChangeRow(
        table: "prompt_stashes", pk: hostPk, cid: "text", val: .string(text),
        colVersion: colVersion, dbVersion: dbVersion, siteId: hostSite, cl: 1, seq: 0
      )
    }
    let hostCreatedAt = CrsqlChangeRow(
      table: "prompt_stashes", pk: hostPk, cid: "created_at", val: .string("2026-11-06T10:00:00.000Z"),
      colVersion: 1, dbVersion: 10, siteId: hostSite, cl: 1, seq: 1
    )
    let hostV1 = hostText("host v1", colVersion: 1, dbVersion: 10)
    for database in [pruned, control] {
      _ = try database.applyChanges([hostV1, hostCreatedAt])
      _ = try database.applyChanges([hostText("host v2", colVersion: 2, dbVersion: 20)])
      try database.executeSqlForTesting("""
        insert into prompt_stashes (id, text, created_at)
        values ('stash-phone', 'phone v1', '2026-11-06T10:01:00.000Z')
      """)
      try database.executeSqlForTesting("update prompt_stashes set text = 'phone v2' where id = 'stash-phone'")
    }
    // The host acknowledged everything up to here; v3 and v4 are unsent.
    let ackedVersion = pruned.currentDbVersion()
    for database in [pruned, control] {
      try database.executeSqlForTesting("update prompt_stashes set text = 'phone v3' where id = 'stash-phone'")
      try database.executeSqlForTesting("update prompt_stashes set text = 'phone v4' where id = 'stash-phone'")
    }
    let unsentBefore = pruned.exportLocalChangesSince(version: ackedVersion, rowLimit: 1_000)
    XCTAssertEqual(unsentBefore.map(\.val), [.string("phone v3"), .string("phone v4")])

    let result = pruned.pruneSupersededSyncChanges(
      localAckedThroughDbVersion: ackedVersion,
      afterRowId: 0,
      scanLimit: 10_000
    )

    XCTAssertEqual(result.nextRowId, 0)
    // Unsent phone changes survive, including 'phone v3', which 'phone v4'
    // already superseded.
    XCTAssertEqual(pruned.exportLocalChangesSince(version: ackedVersion, rowLimit: 1_000), unsentBefore)
    // Superseded rows are gone: the host's v1 and the acknowledged phone v1, v2.
    let textLog = pruned.exportChangesSince(version: 0).filter { $0.cid == "text" }.map(\.val)
    XCTAssertEqual(Set(textLog.compactMap { value -> String? in
      if case .string(let text) = value { return text }
      return nil
    }), ["host v2", "phone v3", "phone v4"])
    XCTAssertEqual(result.deletedCount, 3)
    XCTAssertEqual(pruned.currentDbVersion(), control.currentDbVersion())

    // A later sync converges the same way: a retried batch with the pruned
    // host row is a no-op, and a newer host row lands.
    for database in [pruned, control] {
      _ = try database.applyChanges([hostV1, hostCreatedAt])
    }
    XCTAssertEqual(try textValue(in: prunedURL, table: "prompt_stashes", column: "text", id: "stash-host"), "host v2")
    XCTAssertEqual(try textValue(in: controlURL, table: "prompt_stashes", column: "text", id: "stash-host"), "host v2")
    for database in [pruned, control] {
      _ = try database.applyChanges([hostText("host v3", colVersion: 3, dbVersion: 30)])
    }
    for (database, url) in [(pruned, prunedURL), (control, controlURL)] {
      XCTAssertEqual(try textValue(in: url, table: "prompt_stashes", column: "text", id: "stash-host"), "host v3")
      XCTAssertEqual(try textValue(in: url, table: "prompt_stashes", column: "text", id: "stash-phone"), "phone v4")
      database.close()
    }
  }

  /// A host whose ade.db was recreated or restored from an older copy keeps
  /// its site id (it lives outside the database) and restarts its numbering
  /// and clocks lower. Its new writes must land, not be ignored as older than
  /// the lost history the phone still holds.
  @MainActor
  func testHostHistoryGoingBackwardsResyncsFromZeroAndAppliesTheHostsNewWrites() async throws {
    let profileKey = "ade.sync.hostProfile"
    let profilesKey = "ade.sync.hostProfiles"
    UserDefaults.standard.removeObject(forKey: profileKey)
    UserDefaults.standard.removeObject(forKey: profilesKey)
    defer {
      UserDefaults.standard.removeObject(forKey: profileKey)
      UserDefaults.standard.removeObject(forKey: profilesKey)
    }
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL)
    XCTAssertNil(database.initializationError)
    let hostSite = "5e1f0c2a9b3d4e6f8a7b6c5d4e3f2a1b"
    let hostIdentity = "restored-host-\(UUID().uuidString.lowercased())"
    let hostPk = packedDesktopTextPrimaryKey("stash-host")
    func hostRow(_ cid: String, _ text: String, colVersion: Int, dbVersion: Int, seq: Int) -> CrsqlChangeRow {
      CrsqlChangeRow(
        table: "prompt_stashes", pk: hostPk, cid: cid, val: .string(text),
        colVersion: colVersion, dbVersion: dbVersion, siteId: hostSite, cl: 1, seq: seq
      )
    }
    // The phone synced the host's history through 5_000.
    _ = try database.applyChanges([
      hostRow("text", "before restore", colVersion: 9, dbVersion: 5_000, seq: 0),
      hostRow("created_at", "2026-11-06T10:00:00.000Z", colVersion: 1, dbVersion: 5_000, seq: 1),
    ])
    var profile = HostConnectionProfile(
      hostIdentity: hostIdentity,
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 5_000,
      lastHostDeviceId: hostIdentity,
      lastSuccessfulAddress: nil,
      savedAddressCandidates: [],
      discoveredLanAddresses: [],
      tailscaleAddress: nil
    )
    profile.remoteDbVersionBySite = [hostSite: 5_000]
    UserDefaults.standard.set(try JSONEncoder().encode(profile), forKey: profileKey)

    // The restored host is back at 3_000.
    let service = SyncService(database: database)
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": hostIdentity, "deviceName": "Restored Mac"],
      "serverDbSiteId": hostSite,
      "serverDbVersion": 3_000,
    ])
    // Retire the connection so the reset does not dial a real host.
    service.teardownSocketForTesting()
    await service.awaitHostHistoryResetForTesting()

    // The next hello claims 0, so the host exports everything it holds.
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 0)
    XCTAssertEqual(service.loadProfile()?.remoteDbVersionBySite?[hostSite], 0)
    // The host's current value, numbered and clocked below the lost history.
    _ = try database.applyChanges([
      hostRow("text", "after restore", colVersion: 4, dbVersion: 3_001, seq: 0),
      hostRow("created_at", "2026-11-06T10:00:00.000Z", colVersion: 1, dbVersion: 3_001, seq: 1),
    ])
    XCTAssertEqual(try textValue(in: baseURL, table: "prompt_stashes", column: "text", id: "stash-host"), "after restore")
    database.close()
  }

  func testLocalWritesMintDbVersionsInsideTheHostVersionSpace() throws {
    // Regression for proof artifacts (and any other host row) never reaching the
    // phone: the phone's CRR clock is seeded from the highest db_version it has
    // ever APPLIED and then incremented once per local write, so it mints numbers
    // inside the HOST's version space and runs ahead of the host's watermark.
    // That is why `applyChanges(...).dbVersion` must never advance the host-site
    // cursor in SyncService's `changeset_batch` handler — the host restores that
    // cursor from `hello` and only exports `db_version > cursor`, so every host row
    // below an inflated cursor is skipped permanently.
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let hostDbVersion = 60_210_853
    let packedPk = packedDesktopTextPrimaryKey("stash-host-authored")
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let applied = try database.applyChanges([
      CrsqlChangeRow(
        table: "prompt_stashes", pk: packedPk, cid: "text", val: .string("host draft"),
        colVersion: 1, dbVersion: hostDbVersion, siteId: siteId, cl: 1, seq: 0
      ),
      CrsqlChangeRow(
        table: "prompt_stashes", pk: packedPk, cid: "created_at",
        val: .string("2026-09-09T12:00:00.000Z"),
        colVersion: 1, dbVersion: hostDbVersion, siteId: siteId, cl: 1, seq: 1
      ),
    ])
    XCTAssertEqual(applied.dbVersion, hostDbVersion)

    try database.executeSqlForTesting("""
      insert into prompt_stashes (id, text, created_at)
      values ('stash-phone-authored', 'phone draft', '2026-09-09T12:01:00.000Z')
    """)

    XCTAssertGreaterThan(
      database.currentDbVersion(),
      hostDbVersion,
      "a phone-local write advances the shared clock past the host watermark, so the local clock can never be reported as a host cursor"
    )

    database.close()
  }

  /// List reads take the read-only WAL connection: they answer while a
  /// changeset batch holds the write lock, and after `resetReplica` they read
  /// the new, empty replica, never the former account's rows.
  func testReadsDoNotWaitForTheWriteLockAndFollowReplicaReset() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    func project(_ id: String) -> MobileProjectSummary {
      MobileProjectSummary(
        id: id, displayName: id, rootPath: "/demo/\(id)", defaultBaseRef: "main",
        lastOpenedAt: nil, laneCount: 0, isAvailable: true, isCached: true
      )
    }
    try database.upsertMobileProjectCache(project("project_former"))

    let writerHolds = DispatchSemaphore(value: 0)
    let releaseWriter = DispatchSemaphore(value: 0)
    let writerDone = expectation(description: "writer released")
    DispatchQueue.global(qos: .userInitiated).async {
      database.holdWriteLockForTesting {
        writerHolds.signal()
        releaseWriter.wait()
      }
      writerDone.fulfill()
    }
    writerHolds.wait()
    let readDone = expectation(description: "read answered while the write lock is held")
    let readIds = Locked<[String]>([])
    DispatchQueue.global(qos: .userInitiated).async {
      readIds.set(database.listMobileProjects().map(\.id))
      readDone.fulfill()
    }
    wait(for: [readDone], timeout: 5)
    releaseWriter.signal()
    wait(for: [writerDone], timeout: 5)
    XCTAssertEqual(readIds.get(), ["project_former"])

    try database.resetReplica()
    XCTAssertEqual(database.listMobileProjects().map(\.id), [])
    try database.upsertMobileProjectCache(project("project_current"))
    XCTAssertEqual(database.listMobileProjects().map(\.id), ["project_current"])
    database.close()
    XCTAssertEqual(database.listMobileProjects().map(\.id), [])
  }

  func testUpgradingClearsAPoisonedHostCursorFromAPersistedProfile() throws {
    // A shipped build folded the phone's own CRR write clock into the host
    // cursor it advertised (`dbVersionBySite[hostSiteId]`). That value lives in
    // UserDefaults, so simply fixing the write path is not enough: a fixed
    // build would decode the poisoned number and keep advertising it, and the
    // host exports only `db_version > cursor`. Decoding a profile written
    // before `currentCursorSchemaVersion` must therefore clear both cursor
    // fields exactly once.
    let legacyJson = """
    {
      "hostIdentity": "manual-host",
      "hostName": "My Mac",
      "siteId": "b00e9b92c864a27958669c1595fcb2c3",
      "port": 8787,
      "authKind": "paired",
      "pairedDeviceId": "phone",
      "lastRemoteDbVersion": 60210853,
      "remoteDbVersionBySite": { "b00e9b92c864a27958669c1595fcb2c3": 60210853 },
      "lastHostDeviceId": "manual-host",
      "lastSuccessfulAddress": "192.168.1.2",
      "savedAddressCandidates": ["192.168.1.2"],
      "discoveredLanAddresses": ["192.168.1.2"],
      "updatedAt": "2026-09-09T12:00:00.000Z"
    }
    """.data(using: .utf8)!

    let migrated = try JSONDecoder().decode(HostConnectionProfile.self, from: legacyJson)
    XCTAssertEqual(migrated.lastRemoteDbVersion, 0)
    XCTAssertNil(migrated.remoteDbVersionBySite)
    XCTAssertEqual(migrated.cursorSchemaVersion, HostConnectionProfile.currentCursorSchemaVersion)
    // Everything else survives — this is a cursor migration, not a re-pairing.
    XCTAssertEqual(migrated.hostIdentity, "manual-host")
    XCTAssertEqual(migrated.pairedDeviceId, "phone")
    XCTAssertEqual(migrated.savedAddressCandidates, ["192.168.1.2"])

    // Once re-encoded at the current version the clear does NOT repeat, so
    // ordinary cursor progress persists across launches as before.
    var advanced = migrated
    advanced.lastRemoteDbVersion = 4_120
    advanced.remoteDbVersionBySite = ["b00e9b92c864a27958669c1595fcb2c3": 4_120]
    let roundTripped = try JSONDecoder().decode(
      HostConnectionProfile.self, from: JSONEncoder().encode(advanced)
    )
    XCTAssertEqual(roundTripped.lastRemoteDbVersion, 4_120)
    XCTAssertEqual(roundTripped.remoteDbVersionBySite?["b00e9b92c864a27958669c1595fcb2c3"], 4_120)
  }

  /// A rebuilt profile (each hello, each project switch) keeps the machine's
  /// per-project cursors, or every switch replays the project's whole history;
  /// but never another machine's cursors.
  func testRebuiltProfileCarriesOnlyTheSameMachinesProjectCursors() {
    func profile(identity: String?, bySite: [String: Int]?) -> HostConnectionProfile {
      var value = HostConnectionProfile(
        hostIdentity: identity,
        port: 8787,
        authKind: "paired",
        pairedDeviceId: "phone",
        lastRemoteDbVersion: 0,
        lastHostDeviceId: identity,
        lastSuccessfulAddress: "192.168.1.2",
        savedAddressCandidates: [],
        discoveredLanAddresses: [],
        tailscaleAddress: nil
      )
      value.remoteDbVersionBySite = bySite
      return value
    }
    let cursors = ["site-a": 4_120, "site-b": 77]
    let studio = profile(identity: "Studio-ID", bySite: cursors)

    XCTAssertEqual(syncCarriedRemoteDbVersionBySite(from: studio, helloHostIdentity: "studio-id"), cursors)
    XCTAssertNil(syncCarriedRemoteDbVersionBySite(from: studio, helloHostIdentity: "windows-id"))
    XCTAssertNil(syncCarriedRemoteDbVersionBySite(from: studio, helloHostIdentity: nil))
    XCTAssertNil(syncCarriedRemoteDbVersionBySite(from: profile(identity: nil, bySite: cursors), helloHostIdentity: "studio-id"))
    XCTAssertNil(syncCarriedRemoteDbVersionBySite(from: nil, helloHostIdentity: "studio-id"))
  }

  /// Forgetting a machine hides it only while the account shows it offline: a
  /// desktop that never sleeps used to stay hidden for good.
  @MainActor
  func testHiddenMachineReturnsWhenTheAccountShowsItOnline() {
    let store = HiddenMachineStore.shared
    store.setAccountScope("test-\(UUID().uuidString)")
    defer { store.setAccountScope(nil) }

    store.hide(identity: "windows-id")
    store.hide(identity: "laptop-id")
    XCTAssertTrue(store.isHidden(identity: "WINDOWS-ID"))

    store.reconcile(accountMachines: [(identity: "windows-id", online: true), (identity: "laptop-id", online: false)])
    XCTAssertFalse(store.isHidden(identity: "windows-id"))
    XCTAssertTrue(store.isHidden(identity: "laptop-id"), "An offline machine stays hidden.")

    store.reconcile(accountMachines: [(identity: "laptop-id", online: true)])
    XCTAssertFalse(store.isHidden(identity: "laptop-id"))
  }

  func testDatabaseBootstrapAcceptsDesktopPromptStashChanges() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let stashId = "stash-mobile-schema-compatibility"
    let packedPk = packedDesktopTextPrimaryKey(stashId)
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let result = try database.applyChanges([
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "text", val: .string("  preserve this draft\n"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "attachments_json", val: .string("[{\"path\":\"/project/.ade/attachments/design.png\",\"type\":\"image\"}]"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "attachment_origin_site_id", val: .string(siteId), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "provider", val: .string("codex"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "model_id", val: .string("gpt-5"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "created_at", val: .string("2026-07-28T12:00:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 5),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "move_away_held_at", val: .string("2026-07-28T12:30:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 6),
    ])

    XCTAssertEqual(result.appliedCount, 7)
    XCTAssertEqual(result.touchedTables, ["prompt_stashes"])
    XCTAssertFalse(database.skippedUnknownSyncTables.contains("prompt_stashes"))
    XCTAssertNoThrow(try database.executeSqlForTesting(
      "select move_away_held_at from prompt_stashes limit 0"
    ))

    let promptChanges = database.exportChangesSince(version: 0).filter { $0.table == "prompt_stashes" }
    XCTAssertEqual(promptChanges.count, 7)
    XCTAssertTrue(promptChanges.allSatisfy { $0.pk == packedPk })
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "text" })?.val, .string("  preserve this draft\n"))
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "attachments_json" })?.val, .string("[{\"path\":\"/project/.ade/attachments/design.png\",\"type\":\"image\"}]"))
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "attachment_origin_site_id" })?.val, .string(siteId))
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "move_away_held_at" })?.val, .string("2026-07-28T12:30:00.000Z"))

    database.close()
  }

  func testDatabaseBootstrapMigratesExistingPromptStashesForAttachmentChanges() throws {
    let baseURL = makeTemporaryDirectory()
    let legacyDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists prompt_stashes (
        id text primary key,
        text text not null,
        provider text,
        model_id text,
        created_at text not null
      );
    """)
    XCTAssertNil(legacyDatabase.initializationError)
    legacyDatabase.close()

    let upgradedDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists prompt_stashes (
        id text primary key,
        text text not null,
        attachments_json text not null default '[]',
        attachment_origin_site_id text,
        provider text,
        model_id text,
        created_at text not null
      );
      alter table prompt_stashes add column attachments_json text not null default '[]';
      alter table prompt_stashes add column attachment_origin_site_id text;
    """)
    XCTAssertNil(upgradedDatabase.initializationError)

    let stashId = "stash-upgraded-mobile-schema"
    let packedPk = packedDesktopTextPrimaryKey(stashId)
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let attachmentJson = "[{\"path\":\"/project/.ade/attachments/design.png\",\"type\":\"image\"}]"
    let result = try upgradedDatabase.applyChanges([
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "text", val: .string("preserve this draft"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "attachments_json", val: .string(attachmentJson), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "attachment_origin_site_id", val: .string(siteId), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "provider", val: .string("codex"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "model_id", val: .string("gpt-5"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
      CrsqlChangeRow(table: "prompt_stashes", pk: packedPk, cid: "created_at", val: .string("2026-07-28T12:00:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 5),
    ])

    XCTAssertEqual(result.appliedCount, 6)
    XCTAssertEqual(result.touchedTables, ["prompt_stashes"])
    XCTAssertFalse(upgradedDatabase.skippedUnknownSyncTables.contains("prompt_stashes"))

    let promptChanges = upgradedDatabase.exportChangesSince(version: 0).filter { $0.table == "prompt_stashes" }
    XCTAssertEqual(promptChanges.count, 6)
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "attachments_json" })?.val, .string(attachmentJson))
    XCTAssertEqual(promptChanges.first(where: { $0.cid == "attachment_origin_site_id" })?.val, .string(siteId))

    let updatedAttachmentJson = "[{\"path\":\"https://example.com/reference.png\",\"type\":\"image-url\",\"url\":\"https://example.com/reference.png\"}]"
    try upgradedDatabase.executeSqlForTesting("""
      update prompt_stashes
         set attachments_json = '\(updatedAttachmentJson)'
       where id = '\(stashId)'
    """)
    let upgradedPromptChanges = upgradedDatabase.exportChangesSince(version: 0)
      .filter { $0.table == "prompt_stashes" && $0.cid == "attachments_json" }
    XCTAssertEqual(upgradedPromptChanges.last?.val, .string(updatedAttachmentJson))

    upgradedDatabase.close()
  }

  func testDatabaseReplaysStoredChangesForColumnAddedByAppUpdate() throws {
    let baseURL = makeTemporaryDirectory()
    let legacySchema = """
      create table if not exists notes (
        id text primary key,
        title text not null
      );
    """
    let upgradedSchema = """
      create table if not exists notes (
        id text primary key,
        title text not null,
        body text
      );
      alter table notes add column body text;
    """
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    func change(_ id: String, _ cid: String, _ val: SyncScalarValue, version: Int, seq: Int = 0) -> CrsqlChangeRow {
      CrsqlChangeRow(table: "notes", pk: packedDesktopTextPrimaryKey(id), cid: cid, val: val, colVersion: 1, dbVersion: version, siteId: siteId, cl: 1, seq: seq)
    }

    // The old build lacks `body`: the rows land, the body changes are only stored.
    let legacyDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: legacySchema)
    XCTAssertNil(legacyDatabase.initializationError)
    _ = try legacyDatabase.applyChanges([
      change("kept", "title", .string("Kept"), version: 2),
      change("kept", "body", .string("first"), version: 2, seq: 1),
      change("deleted", "title", .string("Deleted"), version: 2, seq: 2),
      change("deleted", "body", .string("gone"), version: 2, seq: 3),
    ])
    _ = try legacyDatabase.applyChanges([
      change("kept", "body", .string("second"), version: 3),
      change("deleted", "-1", .null, version: 3, seq: 1),
    ])
    XCTAssertEqual(try countRows(in: baseURL, table: "notes"), 1)
    legacyDatabase.close()

    // The update adds the column; the next open fills it from the stored changes.
    let upgradedDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: upgradedSchema)
    XCTAssertNil(upgradedDatabase.initializationError)
    XCTAssertTrue(
      upgradedDatabase.exportLocalChangesSince(version: 0, rowLimit: 100).isEmpty,
      "a replay must not become a local change that is sent back to peers"
    )
    XCTAssertEqual(try textValue(in: baseURL, table: "notes", column: "body", id: "kept"), "second")
    XCTAssertEqual(try countRows(in: baseURL, table: "notes"), 1, "a deleted row must stay deleted")

    // A local edit after the replay survives the next open: the replay ran once.
    try upgradedDatabase.executeSqlForTesting("update notes set body = 'edited here' where id = 'kept'")
    upgradedDatabase.close()
    let reopenedDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: upgradedSchema)
    XCTAssertNil(reopenedDatabase.initializationError)
    XCTAssertFalse(reopenedDatabase.exportLocalChangesSince(version: 0, rowLimit: 100).isEmpty)
    XCTAssertEqual(try textValue(in: baseURL, table: "notes", column: "body", id: "kept"), "edited here")
    reopenedDatabase.close()
  }

  func testFailedCrrAltersRestoreChangeCapture() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory(), bootstrapSQL: """
      create table if not exists alter_rows (
        id text primary key,
        value text not null
      );
    """)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into alter_rows (id, value) values ('row-1', 'before')
    """)
    let versionBeforeFailedAlters = database.currentDbVersion()

    XCTAssertThrowsError(try database.executeSqlForTesting("""
      alter table alter_rows add column value text
    """)) { error in
      XCTAssertTrue((error as NSError).localizedDescription.contains("duplicate column name"))
    }
    XCTAssertThrowsError(try database.executeSqlForTesting("""
      alter table alter_rows add column required_value text not null
    """))

    try database.executeSqlForTesting("""
      update alter_rows set value = 'after' where id = 'row-1'
    """)

    let capturedUpdates = database.exportChangesSince(version: versionBeforeFailedAlters)
      .filter { $0.table == "alter_rows" && $0.cid == "value" }
    XCTAssertEqual(capturedUpdates.last?.val, .string("after"))

    database.close()
  }

  func testDatabaseApplyChangesDoesNotTrapOnOutOfRangeIntegralDouble() throws {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let poison = Double(Int64.max)
    XCTAssertNoThrow(try database.applyChanges([
      CrsqlChangeRow(
        table: "lanes",
        pk: .number(poison),
        cid: "name",
        val: .number(poison),
        colVersion: 1,
        dbVersion: 2,
        siteId: "b00e9b92c864a27958669c1595fcb2c3",
        cl: 1,
        seq: 0
      )
    ]))

    database.close()
  }

  func testDatabaseExportDoesNotTrapOnMaxIntegerPrimaryKey() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory(), bootstrapSQL: """
      create table if not exists numeric_rows (
        id integer primary key,
        value text not null
      );
    """)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into numeric_rows (id, value) values (9223372036854775807, 'max-int')
    """)

    let changes = database.exportChangesSince(version: 0)
    XCTAssertFalse(changes.filter { $0.table == "numeric_rows" }.isEmpty)
    database.close()
  }

  func testSyncChangesetBatchPayloadDecodesLegacyBatchWithoutBatchId() throws {
    let data = """
    {
      "reason": "relay",
      "fromDbVersion": 12,
      "toDbVersion": 14,
      "changes": []
    }
    """.data(using: .utf8)!

    let decoded = try JSONDecoder().decode(SyncChangesetBatchPayload.self, from: data)

    XCTAssertEqual(decoded.batchId, "legacy:12:14:0:empty")
    XCTAssertEqual(decoded.reason, "relay")
    XCTAssertEqual(decoded.fromDbVersion, 12)
    XCTAssertEqual(decoded.toDbVersion, 14)
    XCTAssertTrue(decoded.changes.isEmpty)
  }

  func testDatabaseIgnoresDroppedIncomingSyncTables() throws {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let initialVersion = database.currentDbVersion()
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let changes: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "unified_memories", pk: .string("memory-1"), cid: "content", val: .string("legacy"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "unified_memories_fts", pk: .string("memory-1"), cid: "content", val: .string("legacy"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
    ]

    let result = try database.applyChanges(changes)

    XCTAssertEqual(result.appliedCount, 0)
    XCTAssertEqual(result.dbVersion, initialVersion)
    XCTAssertTrue(result.touchedTables.isEmpty)
    XCTAssertTrue(database.exportChangesSince(version: initialVersion).isEmpty)
    database.close()
  }

  func testDatabaseIgnoresUnknownIncomingSyncTable() throws {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let initialVersion = database.currentDbVersion()
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let change = CrsqlChangeRow(table: "missing_future_table", pk: .string("row-1"), cid: "name", val: .string("future"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0)

    let result = try database.applyChanges([change])
    XCTAssertEqual(result.appliedCount, 0)
    XCTAssertTrue(result.touchedTables.isEmpty)
    XCTAssertEqual(database.currentDbVersion(), initialVersion)
    database.close()
  }

  func testDatabaseDropsRetiredReviewTablesAndIgnoresLegacyIncomingChanges() throws {
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists review_runs (
        id text primary key,
        project_id text not null
      );
      create table if not exists review_findings (
        id text primary key,
        run_id text not null,
        foreign key(run_id) references review_runs(id) on delete cascade
      );
      create table if not exists review_run_publications (
        id text primary key,
        run_id text not null,
        foreign key(run_id) references review_runs(id) on delete cascade
      );
      create table if not exists review_run_artifacts (
        id text primary key,
        run_id text not null,
        foreign key(run_id) references review_runs(id) on delete cascade
      );
      create table if not exists review_reviewer_runs (
        id text primary key,
        run_id text not null,
        foreign key(run_id) references review_runs(id) on delete cascade
      );
      create table if not exists review_candidate_findings (
        id text primary key,
        run_id text not null,
        reviewer_run_id text not null,
        foreign key(run_id) references review_runs(id) on delete cascade,
        foreign key(reviewer_run_id) references review_reviewer_runs(id) on delete cascade
      );
      create table if not exists review_finding_feedback (
        id text primary key,
        finding_id text not null,
        foreign key(finding_id) references review_findings(id) on delete cascade
      );
      create table if not exists review_suppressions (
        id text primary key,
        project_id text not null
      );
      insert or ignore into review_runs (id, project_id) values ('run-1', 'project-1');
      insert or ignore into review_reviewer_runs (id, run_id) values ('reviewer-1', 'run-1');
      insert or ignore into review_findings (id, run_id) values ('finding-1', 'run-1');
      insert or ignore into review_candidate_findings (id, run_id, reviewer_run_id) values ('candidate-1', 'run-1', 'reviewer-1');
      insert or ignore into review_finding_feedback (id, finding_id) values ('feedback-1', 'finding-1');
      insert or ignore into review_run_publications (id, run_id) values ('publication-1', 'run-1');
      insert or ignore into review_run_artifacts (id, run_id) values ('artifact-1', 'run-1');
      insert or ignore into review_suppressions (id, project_id) values ('suppression-1', 'project-1');
    """)
    XCTAssertNil(database.initializationError)

    for table in [
      "review_finding_feedback",
      "review_candidate_findings",
      "review_reviewer_runs",
      "review_run_artifacts",
      "review_run_publications",
      "review_findings",
      "review_runs",
      "review_suppressions",
    ] {
      XCTAssertFalse(try tableExists(in: baseURL, table: table), "\(table) was not dropped on upgrade")
    }
    XCTAssertFalse(try tableExists(in: baseURL, table: "review_runs__crsql_clock"))

    let initialVersion = database.currentDbVersion()
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let changes: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "review_runs", pk: .string("run-2"), cid: "project_id", val: .string("project-1"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "review_findings", pk: .string("finding-2"), cid: "run_id", val: .string("run-2"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
    ]

    let result = try database.applyChanges(changes)

    XCTAssertEqual(result.appliedCount, 0)
    XCTAssertEqual(result.dbVersion, initialVersion)
    XCTAssertTrue(result.touchedTables.isEmpty)
    XCTAssertFalse(database.skippedUnknownSyncTables.contains("review_runs"))
    XCTAssertFalse(database.skippedUnknownSyncTables.contains("review_findings"))
    database.close()
  }

  func testDatabaseChangeNotificationDoesNotDeadlockMainObserverReadingDatabase() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory(), bootstrapSQL: """
      create table if not exists notify_deadlock_rows (
        id text primary key,
        value text
      );
    """)
    XCTAssertNil(database.initializationError)

    let tableName = "notify_deadlock_rows"
    let applyReturned = expectation(description: "applyChanges returned")
    let notificationDelivered = expectation(description: "database change notification delivered")
    let applyFailure = ManagedAtomicErrorBox()
    let initialVersion = database.currentDbVersion()

    let observer = NotificationCenter.default.addObserver(
      forName: .adeDatabaseDidChange,
      object: nil,
      queue: .main
    ) { notification in
      let touchedTables = Set(
        (notification.userInfo?[ADEDatabaseChangeNotification.touchedTablesUserInfoKey] as? [String] ?? [])
          .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
      )
      guard touchedTables.contains(tableName) else { return }
      _ = database.currentDbVersion()
      notificationDelivered.fulfill()
    }
    defer {
      NotificationCenter.default.removeObserver(observer)
      database.close()
    }

    DispatchQueue.global(qos: .userInitiated).async {
      do {
        _ = try database.applyChanges([
          CrsqlChangeRow(
            table: tableName,
            pk: .string("row-1"),
            cid: "value",
            val: .string("synced"),
            colVersion: 1,
            dbVersion: initialVersion + 1,
            siteId: "b00e9b92c864a27958669c1595fcb2c3",
            cl: 1,
            seq: 0
          )
        ])
      } catch {
        applyFailure.store(error)
      }
      applyReturned.fulfill()
    }

    wait(for: [applyReturned, notificationDelivered], timeout: 5)
    XCTAssertNil(applyFailure.value)
  }

  func testDatabaseAppliesPackedTextPrimaryKeysFromDesktopChanges() throws {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let laneId = "c5388add-348f-4266-b78c-d325dd447917"
    let packedPk = packedDesktopTextPrimaryKey(laneId)
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"

    let changes: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "name", val: .string("Primary"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "description", val: .string("Main repository workspace"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "lane_type", val: .string("primary"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "base_ref", val: .string("main"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "branch_ref", val: .string("dev"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "worktree_path", val: .string("/tmp/ade"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 5),
      CrsqlChangeRow(table: "lanes", pk: packedPk, cid: "created_at", val: .string("2026-03-15T00:00:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 6),
    ]

    let result = try database.applyChanges(changes)
    XCTAssertEqual(result.appliedCount, changes.count)

    let mirrored = database.fetchLanes(includeArchived: true)
    XCTAssertEqual(mirrored.count, 1)
    XCTAssertEqual(mirrored.first?.id, laneId)
    XCTAssertEqual(mirrored.first?.name, "Primary")

    database.close()
  }

  func testDatabaseSuspendsForeignKeysWhileApplyingRemoteChanges() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeProjectLaneForeignKeyDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let projectId = "project-1"
    let laneId = "lane-1"
    let changes: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "project_id", val: .string(projectId), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "name", val: .string("Primary"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "lane_type", val: .string("primary"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "base_ref", val: .string("main"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "branch_ref", val: .string("main"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "worktree_path", val: .string("/tmp/project"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 5),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "status", val: .string("active"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 6),
      CrsqlChangeRow(table: "lanes", pk: .string(laneId), cid: "created_at", val: .string("2026-03-15T00:00:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 7),
      CrsqlChangeRow(table: "projects", pk: .string(projectId), cid: "root_path", val: .string("/tmp/project"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 8),
      CrsqlChangeRow(table: "projects", pk: .string(projectId), cid: "display_name", val: .string("ADE"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 9),
      CrsqlChangeRow(table: "projects", pk: .string(projectId), cid: "default_base_ref", val: .string("main"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 10),
      CrsqlChangeRow(table: "projects", pk: .string(projectId), cid: "created_at", val: .string("2026-03-15T00:00:00.000Z"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 11),
      CrsqlChangeRow(table: "projects", pk: .string(projectId), cid: "last_opened_at", val: .string("2026-03-15T00:00:00.000Z"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 12),
    ]

    let result = try database.applyChanges(changes)

    XCTAssertEqual(result.appliedCount, changes.count)
    XCTAssertEqual(try countRows(in: baseURL, table: "projects"), 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "lanes"), 1)
    database.close()
  }

  func testDatabaseDefersRemoteSessionInsertUntilRequiredColumnsArrive() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
    """)

    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let sessionPk = packedDesktopTextPrimaryKey("session-1")
    let firstBatch: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "title", val: .string("Mobile sync test"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "tool_type", val: .string("codex-chat"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "started_at", val: .string("2026-04-20T00:01:00.000Z"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "transcript_path", val: .string(""), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "status", val: .string("running"), colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
    ]
    let secondBatch = [
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "lane_id", val: .string("lane-1"), colVersion: 1, dbVersion: 3, siteId: siteId, cl: 1, seq: 0),
    ]

    XCTAssertNoThrow(try database.applyChanges(firstBatch))
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 0)

    XCTAssertNoThrow(try database.applyChanges(secondBatch))
    let sessions = database.fetchSessions()
    XCTAssertEqual(sessions.count, 1)
    XCTAssertEqual(sessions.first?.id, "session-1")
    XCTAssertEqual(sessions.first?.laneId, "lane-1")
    XCTAssertEqual(sessions.first?.title, "Mobile sync test")
    database.close()
  }

  func testDatabaseFetchSessionIsScopedToActiveProject() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values
        ('project-1', '/tmp/project-one', 'One', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'),
        ('project-2', '/tmp/project-two', 'Two', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z');

      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values
        ('lane-1', 'project-1', 'Project one lane', 'worktree', 'main', 'main', '/tmp/project-one', 'active', '2026-04-20T00:00:00.000Z'),
        ('lane-2', 'project-2', 'Project two lane', 'worktree', 'main', 'main', '/tmp/project-two', 'active', '2026-04-20T00:00:00.000Z');

      insert into terminal_sessions (
        id, lane_id, title, started_at, transcript_path, status, tool_type
      ) values
        ('session-active', 'lane-1', 'Active project chat', '2026-04-20T00:01:00.000Z', '', 'running', 'codex-chat'),
        ('session-foreign', 'lane-2', 'Foreign project chat', '2026-04-20T00:02:00.000Z', '', 'running', 'codex-chat');
    """)

    database.setActiveProjectId("project-1")

    XCTAssertEqual(database.fetchSession(id: "session-active")?.id, "session-active")
    XCTAssertNil(database.fetchSession(id: "session-foreign"))
    XCTAssertEqual(database.fetchSessions().map(\.id), ["session-active"])
    database.close()
  }

  func testDatabaseRecreatesDeferredRowAfterStoredDeleteMarker() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
    """)

    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let sessionPk = packedDesktopTextPrimaryKey("session-recreated")
    let staleDelete = CrsqlChangeRow(
      table: "terminal_sessions",
      pk: sessionPk,
      cid: "-1",
      val: .null,
      colVersion: 2,
      dbVersion: 2,
      siteId: siteId,
      cl: 1,
      seq: 0
    )
    let recreate: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "title", val: .string("Recreated"), colVersion: 3, dbVersion: 3, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "started_at", val: .string("2026-04-20T00:01:00.000Z"), colVersion: 3, dbVersion: 3, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "transcript_path", val: .string(""), colVersion: 3, dbVersion: 3, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "status", val: .string("running"), colVersion: 3, dbVersion: 3, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "terminal_sessions", pk: sessionPk, cid: "lane_id", val: .string("lane-1"), colVersion: 3, dbVersion: 3, siteId: siteId, cl: 1, seq: 4),
    ]

    XCTAssertNoThrow(try database.applyChanges([staleDelete]))
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 0)
    XCTAssertNoThrow(try database.applyChanges(recreate))

    let sessions = database.fetchSessions()
    XCTAssertEqual(sessions.count, 1)
    XCTAssertEqual(sessions.first?.id, "session-recreated")
    XCTAssertEqual(sessions.first?.title, "Recreated")
    database.close()
  }

  func testReplaceTerminalSessionsDoesNotBreakCheckpointSessionReferences() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
      create table if not exists checkpoints (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        session_id text,
        sha text not null,
        created_at text not null,
        foreign key(project_id) references projects(id),
        foreign key(lane_id) references lanes(id),
        foreign key(session_id) references terminal_sessions(id)
      );
    """)

    let session = makeTerminalSessionSummary(
      id: "session-with-checkpoint",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Before refresh"
    )
    try database.replaceTerminalSessions([session])
    try database.executeSqlForTesting("""
      insert into checkpoints (
        id, project_id, lane_id, session_id, sha, created_at
      ) values (
        'checkpoint-1', 'project-1', 'lane-1', 'session-with-checkpoint', 'abc123', '2026-04-20T00:01:00.000Z'
      );
    """)

    let updatedSession = makeTerminalSessionSummary(
      id: "session-with-checkpoint",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "After refresh"
    )

    XCTAssertNoThrow(try database.replaceTerminalSessions([updatedSession]))
    XCTAssertEqual(database.fetchSessions().first?.title, "After refresh")
    XCTAssertEqual(try countRows(in: baseURL, table: "checkpoints"), 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 1)
    database.close()
  }

  func testReplaceTerminalSessionsDetachesCheckpointsBeforeDeletingStaleSessions() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
      create table if not exists checkpoints (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        session_id text,
        sha text not null,
        created_at text not null,
        foreign key(project_id) references projects(id),
        foreign key(lane_id) references lanes(id),
        foreign key(session_id) references terminal_sessions(id)
      );
    """)

    let staleSession = makeTerminalSessionSummary(
      id: "stale-session",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Stale"
    )
    let keptSession = makeTerminalSessionSummary(
      id: "kept-session",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Kept"
    )
    try database.replaceTerminalSessions([staleSession, keptSession])
    try database.executeSqlForTesting("""
      insert into checkpoints (
        id, project_id, lane_id, session_id, sha, created_at
      ) values (
        'checkpoint-1', 'project-1', 'lane-1', 'stale-session', 'abc123', '2026-04-20T00:01:00.000Z'
      );
    """)

    XCTAssertNoThrow(try database.replaceTerminalSessions([keptSession]))
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "checkpoints"), 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "checkpoints where session_id is null"), 1)
    database.close()
  }

  func testReplaceTerminalSessionsDetachesClaudeSessionsBeforeDeletingStaleSessionsWithOrphanedLanes() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
      create table if not exists claude_sessions (
        session_id text primary key,
        lane_id text not null,
        chat_session_id text unique,
        title text,
        tags_json text,
        created_at text not null,
        updated_at text not null,
        foreign key(lane_id) references lanes(id),
        foreign key(chat_session_id) references terminal_sessions(id) on delete set null
      );
    """)

    let staleSession = makeTerminalSessionSummary(
      id: "stale-session",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Stale"
    )
    let keptSession = makeTerminalSessionSummary(
      id: "kept-session",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Kept"
    )
    try database.replaceTerminalSessions([staleSession, keptSession])
    try database.executeSqlForTesting("""
      pragma foreign_keys = off;
      insert into claude_sessions (
        session_id, lane_id, chat_session_id, title, tags_json, created_at, updated_at
      ) values (
        'legacy-claude-session', 'missing-lane', 'stale-session', 'Legacy', null, '2026-04-20T00:01:00.000Z', '2026-04-20T00:01:00.000Z'
      );
      pragma foreign_keys = on;
    """)

    XCTAssertNoThrow(try database.replaceTerminalSessions([keptSession]))
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "claude_sessions where chat_session_id is null"), 1)
    database.close()
  }

  func testReplaceTerminalSessionsSkipsSessionsForMissingLanes() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeTerminalSessionSyncDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-04-20T00:00:00.000Z', '2026-04-20T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at
      ) values (
        'lane-1', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project', 'active', '2026-04-20T00:00:00.000Z'
      );
    """)

    let validSession = makeTerminalSessionSummary(
      id: "valid-session",
      laneId: "lane-1",
      laneName: "Primary",
      toolType: "codex-chat",
      title: "Valid"
    )
    let missingLaneSession = makeTerminalSessionSummary(
      id: "missing-lane-session",
      laneId: "missing-lane",
      laneName: "Missing",
      toolType: "codex-chat",
      title: "Missing lane"
    )

    XCTAssertNoThrow(try database.replaceTerminalSessions([validSession, missingLaneSession]))
    let sessions = database.fetchSessions()
    XCTAssertEqual(sessions.map(\.id), ["valid-session"])
    XCTAssertEqual(try countRows(in: baseURL, table: "terminal_sessions"), 1)
    database.close()
  }

  func testDatabaseIgnoresHydrationOwnedLaneStateSnapshotChanges() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeLaneHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    let laneSnapshotChanges = [
      CrsqlChangeRow(
        table: "lane_state_snapshots",
        pk: packedDesktopTextPrimaryKey("lane-primary"),
        cid: "dirty",
        val: .number(1),
        colVersion: 1,
        dbVersion: 2,
        siteId: "b00e9b92c864a27958669c1595fcb2c3",
        cl: 1,
        seq: 0
      ),
      CrsqlChangeRow(
        table: "lane_state_snapshots",
        pk: packedDesktopTextPrimaryKey("lane-primary"),
        cid: "ahead",
        val: .number(3),
        colVersion: 1,
        dbVersion: 2,
        siteId: "b00e9b92c864a27958669c1595fcb2c3",
        cl: 1,
        seq: 1
      ),
    ]

    let result = try database.applyChanges(laneSnapshotChanges)

    XCTAssertEqual(result.appliedCount, 0)
    XCTAssertEqual(try countRows(in: baseURL, table: "lane_state_snapshots"), 0)
    database.close()
  }

  func testHydrationOwnedSnapshotTablesDoNotRegisterCrrMetadata() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    XCTAssertTrue(try tableExists(in: baseURL, table: "lanes__crsql_clock"))
    XCTAssertFalse(try tableExists(in: baseURL, table: "lane_state_snapshots__crsql_clock"))
    XCTAssertFalse(try tableExists(in: baseURL, table: "pull_request_snapshots__crsql_clock"))
    database.close()
  }

  func testDatabaseTreatsCrsqlDeleteSentinelAsRowDelete() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeConflictPredictionsDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into conflict_predictions (
        id, project_id, lane_a_id, lane_b_id, status, predicted_at
      ) values (
        'prediction-1', 'project-1', 'lane-a', null, 'clean', '2026-03-17T00:00:00.000Z'
      )
    """)

    let deleteChange = CrsqlChangeRow(
      table: "conflict_predictions",
      pk: .bytes(SyncScalarBytes(type: "bytes", base64: packedDesktopTextPrimaryKeyData("prediction-1").base64EncodedString())),
      cid: "-1",
      val: .null,
      colVersion: 2,
      dbVersion: 2,
      siteId: "b00e9b92c864a27958669c1595fcb2c3",
      cl: 1,
      seq: 0
    )

    let result = try database.applyChanges([deleteChange])
    XCTAssertEqual(result.appliedCount, 1)

    XCTAssertEqual(try countRows(in: baseURL, table: "conflict_predictions"), 0)
    database.close()
  }

  func testDatabaseTreatsLegacyDeleteSentinelAsRowDelete() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeConflictPredictionsDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into conflict_predictions (
        id, project_id, lane_a_id, lane_b_id, status, predicted_at
      ) values (
        'prediction-legacy', 'project-1', 'lane-a', null, 'clean', '2026-03-17T00:00:00.000Z'
      )
    """)

    let deleteChange = CrsqlChangeRow(
      table: "conflict_predictions",
      pk: .bytes(SyncScalarBytes(type: "bytes", base64: packedDesktopTextPrimaryKeyData("prediction-legacy").base64EncodedString())),
      cid: "__ade_deleted",
      val: .null,
      colVersion: 2,
      dbVersion: 2,
      siteId: "b00e9b92c864a27958669c1595fcb2c3",
      cl: 1,
      seq: 0
    )

    let result = try database.applyChanges([deleteChange])
    XCTAssertEqual(result.appliedCount, 1)
    XCTAssertEqual(try countRows(in: baseURL, table: "conflict_predictions"), 0)
    database.close()
  }

  func testDatabaseSkipsAllNullTombstoneRows() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeConflictPredictionsDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    let pk = packedDesktopTextPrimaryKey("prediction-2")
    let siteId = "b00e9b92c864a27958669c1595fcb2c3"
    let changes: [CrsqlChangeRow] = [
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "project_id", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 0),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "lane_a_id", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 1),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "lane_b_id", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 2),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "status", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 3),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "conflicting_files_json", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 4),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "overlap_files_json", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 5),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "lane_a_sha", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 6),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "lane_b_sha", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 7),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "predicted_at", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 8),
      CrsqlChangeRow(table: "conflict_predictions", pk: pk, cid: "expires_at", val: .null, colVersion: 1, dbVersion: 2, siteId: siteId, cl: 1, seq: 9),
    ]

    let result = try database.applyChanges(changes)
    XCTAssertEqual(result.appliedCount, changes.count)

    XCTAssertEqual(try countRows(in: baseURL, table: "conflict_predictions"), 0)
    database.close()
  }

  func testDatabaseReplaceLaneSnapshotsHydratesProvidedLaneGraph() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeLaneHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      )
    """)

    try database.replaceLaneSnapshots([
      LaneSummary(
        id: "lane-primary",
        name: "Primary",
        description: "Main workspace",
        laneType: "primary",
        baseRef: "main",
        branchRef: "dev",
        worktreePath: "/tmp/project",
        attachedRootPath: nil,
        isEditProtected: true,
        status: LaneStatus(dirty: true, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
        color: "violet",
        icon: .shield,
        tags: ["protected"],
        folder: "root",
        createdAt: "2026-03-17T00:00:00.000Z",
        archivedAt: nil
      ),
      LaneSummary(
        id: "lane-child",
        name: "linear test",
        description: nil,
        laneType: "worktree",
        baseRef: "dev",
        branchRef: "ade/linear-test",
        worktreePath: "/tmp/project/.ade/worktrees/linear-test",
        attachedRootPath: "/tmp/project/.ade/worktrees/linear-test",
        isEditProtected: false,
        status: LaneStatus(dirty: false, ahead: 0, behind: 1, remoteBehind: 0, rebaseInProgress: false),
        color: nil,
        icon: nil,
        tags: ["ios"],
        folder: "worktrees",
        createdAt: "2026-03-17T00:05:00.000Z",
        archivedAt: nil
      ),
    ])

    let mirrored = database.fetchLanes(includeArchived: true)
    XCTAssertEqual(mirrored.map(\.id), ["lane-primary", "lane-child"])
    XCTAssertEqual(mirrored.last?.status.behind, 1)
    XCTAssertEqual(mirrored.first?.isEditProtected, true)
    XCTAssertEqual(mirrored.first?.color, "violet")
    XCTAssertEqual(mirrored.last?.attachedRootPath, "/tmp/project/.ade/worktrees/linear-test")
    XCTAssertEqual(database.listWorkspaces().first?.isReadOnlyByDefault, false)
    database.close()
  }

  // Regression: DatabaseService wraps one raw SQLite connection. The off-main
  // SyncService apply Task and the @MainActor hydration/read calls used to race
  // on that single connection, opening overlapping BEGIN/commit transactions
  // ("cannot start a transaction within a transaction") and colliding on the
  // non-atomic localDbVersion bump. The serial accessQueue must make every
  // public entry point mutually exclusive. Hammer applyChanges on one queue and
  // replaceLaneSnapshots/fetchLanes on another and assert: no transaction throw
  // and a monotonic db_version.
  func testDatabaseConcurrentApplyAndHydrationStaySerialized() throws {
    let source = makeDatabase(baseURL: makeTemporaryDirectory())
    try source.executeSqlForTesting("""
      insert into lanes (
        id, name, description, lane_type, base_ref, branch_ref, worktree_path, parent_lane_id, created_at, archived_at
      ) values (
        'lane-remote', 'Remote', null, 'worktree', 'origin/main', 'feature/remote', '/tmp/remote', null, '2026-03-15T00:00:00.000Z', null
      )
    """)
    let remoteChanges = source.exportChangesSince(version: 0)
    source.close()
    XCTAssertFalse(remoteChanges.isEmpty)

    let database = makeLaneHydrationDatabase(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      )
    """)
    database.setActiveProjectId("project-1")

    let hydrationLanes = [
      LaneSummary(
        id: "lane-primary",
        name: "Primary",
        description: nil,
        laneType: "primary",
        baseRef: "main",
        branchRef: "dev",
        worktreePath: "/tmp/project",
        attachedRootPath: nil,
        isEditProtected: false,
        status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
        color: nil,
        icon: nil,
        tags: [],
        folder: nil,
        createdAt: "2026-03-17T00:00:00.000Z",
        archivedAt: nil
      )
    ]

    let iterations = 3000
    let applyFailure = ManagedAtomicErrorBox()
    let hydrationFailure = ManagedAtomicErrorBox()
    let monotonicViolation = ManagedAtomicErrorBox()

    let group = DispatchGroup()
    let applyQueue = DispatchQueue(label: "test.apply")
    let hydrationQueue = DispatchQueue(label: "test.hydration")

    group.enter()
    applyQueue.async {
      var lastVersion = 0
      for _ in 0..<iterations {
        do {
          _ = try database.applyChanges(remoteChanges)
        } catch {
          applyFailure.store(error)
          break
        }
        let version = database.currentDbVersion()
        if version < lastVersion {
          monotonicViolation.store(NSError(domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "db_version regressed \(lastVersion) -> \(version)"]))
          break
        }
        lastVersion = version
      }
      group.leave()
    }

    group.enter()
    hydrationQueue.async {
      for _ in 0..<iterations {
        do {
          try database.replaceLaneSnapshots(hydrationLanes)
        } catch {
          hydrationFailure.store(error)
          break
        }
        _ = database.fetchLanes(includeArchived: true)
      }
      group.leave()
    }

    let waitResult = group.wait(timeout: .now() + 60)
    XCTAssertEqual(waitResult, .success, "concurrent DB workload timed out (possible deadlock)")
    XCTAssertNil(applyFailure.value, "applyChanges threw under concurrency: \(String(describing: applyFailure.value))")
    XCTAssertNil(hydrationFailure.value, "replaceLaneSnapshots threw under concurrency: \(String(describing: hydrationFailure.value))")
    XCTAssertNil(monotonicViolation.value, "db_version was not monotonic: \(String(describing: monotonicViolation.value))")
    database.close()
  }

  func testDatabaseReplaceLaneSnapshotsCanRefreshWithCachedWorkSessions() throws {
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    let initialLane = LaneSummary(
      id: "lane-primary",
      name: "Primary",
      description: nil,
      laneType: "primary",
      baseRef: "main",
      branchRef: "main",
      worktreePath: "/tmp/project",
      attachedRootPath: nil,
      isEditProtected: true,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: "2026-03-17T00:00:00.000Z",
      archivedAt: nil
    )

    try database.replaceLaneSnapshots([initialLane])
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-1",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: nil,
        tracked: true,
        pinned: false,
        goal: "Keep Work cache",
        toolType: "claude-chat",
        title: "Cached chat",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: nil,
        exitCode: nil,
        transcriptPath: "/tmp/session-1.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: "Still visible",
        summary: nil,
        runtimeState: "running"
      ),
    ])

    let refreshedLane = LaneSummary(
      id: "lane-primary",
      name: "Primary",
      description: nil,
      laneType: "primary",
      baseRef: "main",
      branchRef: "main",
      worktreePath: "/tmp/project",
      attachedRootPath: nil,
      isEditProtected: true,
      status: LaneStatus(dirty: true, ahead: 2, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: "2026-03-17T00:00:00.000Z",
      archivedAt: nil
    )

    try database.replaceLaneSnapshots([refreshedLane])

    XCTAssertEqual(database.fetchSessions().map(\.id), ["session-1"])
    XCTAssertEqual(database.fetchLanes(includeArchived: true).first?.status.ahead, 2)
    database.close()
  }

  func testDatabaseReplaceLaneSnapshotsArchivesMissingLanesWithCachedWorkSessions() throws {
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    let primaryLane = makeLaneListSnapshot(
      id: "lane-primary",
      name: "Primary",
      laneType: "primary",
      baseRef: "main",
      branchRef: "main",
      worktreePath: "/tmp/project",
      description: nil,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      runtime: LaneRuntimeSummary(bucket: "none", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0),
      createdAt: "2026-03-17T00:00:00.000Z",
      archivedAt: nil
    ).lane
    let staleLane = makeLaneListSnapshot(
      id: "lane-stale",
      name: "Deleted lane",
      laneType: "worktree",
      baseRef: "main",
      branchRef: "ade/deleted-lane",
      worktreePath: "/tmp/project/.ade/worktrees/deleted-lane",
      description: nil,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      runtime: LaneRuntimeSummary(bucket: "running", runningCount: 1, awaitingInputCount: 0, endedCount: 0, sessionCount: 1),
      createdAt: "2026-03-17T00:05:00.000Z",
      archivedAt: nil
    ).lane

    try database.replaceLaneSnapshots([primaryLane, staleLane])
    try database.replaceTerminalSessions([
      makeTerminalSessionSummary(
        id: "stale-session",
        laneId: "lane-stale",
        laneName: "Deleted lane",
        toolType: "codex-chat",
        title: "Cached deleted-lane chat"
      ),
    ])

    XCTAssertNoThrow(try database.replaceLaneSnapshots([primaryLane]))

    XCTAssertEqual(database.fetchLaneListSnapshots(includeArchived: true).map(\.lane.id), ["lane-primary"])
    XCTAssertEqual(database.fetchLanes(includeArchived: false).map(\.id), ["lane-primary"])
    XCTAssertNotNil(database.fetchLanes(includeArchived: true).first(where: { $0.id == "lane-stale" })?.archivedAt)
    XCTAssertEqual(database.fetchSessions().map(\.id), ["stale-session"])
    database.close()
  }

  func testDatabaseReplaceLaneSnapshotsHandlesLargeLaneSets() throws {
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    let lanes = (0..<925).map { index in
      makeLaneListSnapshot(
        id: "lane-\(index)",
        name: "Lane \(index)",
        laneType: index == 0 ? "primary" : "worktree",
        baseRef: "main",
        branchRef: index == 0 ? "main" : "ade/lane-\(index)",
        worktreePath: index == 0 ? "/tmp/project" : "/tmp/project/.ade/worktrees/lane-\(index)",
        description: nil,
        status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
        runtime: LaneRuntimeSummary(bucket: "none", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0),
        createdAt: String(format: "2026-03-17T00:%02d:00.000Z", index % 60),
        archivedAt: nil
      ).lane
    }

    XCTAssertNoThrow(try database.replaceLaneSnapshots(lanes))
    XCTAssertEqual(database.fetchLaneListSnapshots(includeArchived: true).count, lanes.count)

    let refreshed = Array(lanes.prefix(900))
    XCTAssertNoThrow(try database.replaceLaneSnapshots(refreshed))
    XCTAssertEqual(database.fetchLaneListSnapshots(includeArchived: true).count, refreshed.count)
    XCTAssertEqual(database.fetchLanes(includeArchived: false).count, refreshed.count)
    XCTAssertNotNil(database.fetchLanes(includeArchived: true).first(where: { $0.id == "lane-924" })?.archivedAt)
    database.close()
  }

  func testDatabaseReplaceLaneSnapshotsPersistsRichLaneListSnapshots() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeLaneHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    let activeLane = LaneSummary(
      id: "lane-child",
      name: "Feature lane",
      description: "iOS lanes parity",
      laneType: "worktree",
      baseRef: "main",
      branchRef: "ade/ios-lanes",
      worktreePath: "/tmp/project/.ade/worktrees/ios-lanes",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: true, ahead: 2, behind: 1, remoteBehind: 0, rebaseInProgress: false),
      color: "teal",
      icon: .bolt,
      tags: ["mobile"],
      folder: "worktrees",
      createdAt: "2026-03-17T00:05:00.000Z",
      archivedAt: nil
    )
    let archivedLane = LaneSummary(
      id: "lane-archived",
      name: "Old lane",
      description: nil,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "ade/old-lane",
      worktreePath: "/tmp/project/.ade/worktrees/old-lane",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil,
      icon: nil,
      tags: [],
      folder: "worktrees",
      createdAt: "2026-03-16T00:05:00.000Z",
      archivedAt: "2026-03-18T00:00:00.000Z"
    )

    try database.replaceLaneSnapshots(
      [activeLane, archivedLane],
      snapshots: [
        LaneListSnapshot(
          lane: activeLane,
          runtime: LaneRuntimeSummary(bucket: "running", runningCount: 1, awaitingInputCount: 1, endedCount: 0, sessionCount: 2),
          conflictStatus: ConflictStatus(
            laneId: "lane-child",
            status: "conflict-predicted",
            overlappingFileCount: 2,
            peerConflictCount: 1,
            lastPredictedAt: "2026-03-18T00:13:00.000Z"
          ),
          stateSnapshot: LaneStateSnapshotSummary(
            laneId: "lane-child",
            agentSummary: ["summary": .string("Codex running")],
            updatedAt: "2026-03-18T00:14:00.000Z"
          )
        ),
        LaneListSnapshot(
          lane: archivedLane,
          runtime: LaneRuntimeSummary(bucket: "ended", runningCount: 0, awaitingInputCount: 0, endedCount: 1, sessionCount: 1),
          conflictStatus: nil,
          stateSnapshot: nil
        ),
      ]
    )

    let activeSnapshots = database.fetchLaneListSnapshots(includeArchived: false)
    XCTAssertEqual(activeSnapshots.map(\.lane.id), ["lane-child"])
    XCTAssertEqual(activeSnapshots.first?.runtime.bucket, "running")
    XCTAssertEqual(activeSnapshots.first?.conflictStatus?.overlappingFileCount, 2)
    XCTAssertEqual(activeSnapshots.first?.stateSnapshot?.agentSummary?["summary"], .string("Codex running"))

    let allSnapshots = database.fetchLaneListSnapshots(includeArchived: true)
    XCTAssertEqual(Set(allSnapshots.map(\.lane.id)), Set(["lane-child", "lane-archived"]))
    database.close()
  }

  func testDatabaseReplaceTerminalSessionsHydratesHostSessionProjection() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-1",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: "pty-1",
        tracked: true,
        pinned: false,
        goal: "Run tests",
        toolType: "shell",
        title: "npm test",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: nil,
        exitCode: nil,
        transcriptPath: "/tmp/session-1.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: "Tests starting",
        summary: nil,
        runtimeState: "running",
        resumeCommand: "npm test"
      ),
    ])

    let sessions = database.fetchSessions()
    XCTAssertEqual(sessions.count, 1)
    XCTAssertEqual(sessions.first?.id, "session-1")
    XCTAssertEqual(sessions.first?.laneName, "Primary")
    XCTAssertEqual(sessions.first?.lastOutputPreview, "Tests starting")
    database.close()
  }

  func testDatabaseReplaceTerminalSessionsPreservesRuntimeAndResumeMetadata() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-1",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: nil,
        tracked: true,
        pinned: true,
        manuallyNamed: true,
        goal: "Resume mobile parity",
        toolType: "codex-chat",
        title: "Named chat",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: nil,
        exitCode: nil,
        transcriptPath: "/tmp/session-1.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: "Waiting for approval",
        summary: "Follow-up needed",
        runtimeState: "waiting-input",
        resumeCommand: "codex resume thread-1",
        resumeMetadata: TerminalResumeMetadata(
          provider: "codex",
          targetKind: "thread",
          targetId: "thread-1",
          launch: TerminalResumeLaunchConfig(
            permissionMode: "edit",
            claudePermissionMode: nil,
            codexApprovalPolicy: "on-request",
            codexSandbox: "workspace-write",
            codexConfigSource: "flags"
          ),
          target: nil,
          permissionMode: "edit",
          orchestrationParentSessionId: "chat-parent",
          spawnKind: .subagent
        ),
        chatIdleSinceAt: "2026-03-17T00:11:00.000Z"
      ),
    ])

    let session = try XCTUnwrap(database.fetchSessions().first)
    XCTAssertEqual(session.runtimeState, "waiting-input")
    XCTAssertEqual(session.chatIdleSinceAt, "2026-03-17T00:11:00.000Z")
    XCTAssertEqual(session.resumeMetadata?.provider, "codex")
    XCTAssertEqual(session.resumeMetadata?.targetKind, "thread")
    XCTAssertEqual(session.resumeMetadata?.targetId, "thread-1")
    XCTAssertEqual(session.resumeMetadata?.launch.codexApprovalPolicy, "on-request")
    XCTAssertEqual(session.resumeMetadata?.launch.codexSandbox, "workspace-write")
    XCTAssertEqual(session.resumeMetadata?.launch.codexConfigSource, "flags")
    XCTAssertEqual(session.resumeMetadata?.orchestrationParentSessionId, "chat-parent")
    XCTAssertEqual(session.resumeMetadata?.spawnKind, .subagent)
    XCTAssertEqual(session.orchestrationParentSessionId, "chat-parent")
    XCTAssertEqual(session.spawnKind, .subagent)
    XCTAssertTrue(session.manuallyNamed ?? false)
    database.close()
  }

  func testDatabaseUpdateSessionMetaPersistsRenamePinnedAndManualName() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-rename",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: nil,
        tracked: true,
        pinned: false,
        manuallyNamed: false,
        goal: nil,
        toolType: "codex-chat",
        title: "Original title",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: nil,
        exitCode: nil,
        transcriptPath: "/tmp/session-rename.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: nil,
        summary: nil,
        runtimeState: "running",
        resumeCommand: "codex",
        resumeMetadata: nil,
        chatIdleSinceAt: nil
      ),
    ])

    try database.updateSessionMeta(
      sessionId: "session-rename",
      title: "Renamed from phone",
      pinned: true,
      manuallyNamed: true
    )

    let session = try XCTUnwrap(database.fetchSessions().first)
    XCTAssertEqual(session.title, "Renamed from phone")
    XCTAssertTrue(session.pinned)
    XCTAssertTrue(session.manuallyNamed ?? false)
    database.close()
  }

  func testDatabaseReplaceTerminalSessionsPersistsChatSessionId() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    var session = TerminalSessionSummary(
      id: "session-chat-owned",
      laneId: "lane-primary",
      laneName: "Primary",
      ptyId: "pty-1",
      tracked: true,
      pinned: false,
      goal: nil,
      toolType: "shell",
      title: "App Control terminal",
      status: "running",
      startedAt: "2026-03-17T00:10:00.000Z",
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "/tmp/session-chat-owned.log",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: "running",
      resumeCommand: nil
    )
    session.chatSessionId = "chat-abc"
    session.settledAt = "2026-03-17T00:12:00.000Z"
    session.statusNote = "Finished the mobile mirror"
    session.attentionRequestedAt = "2026-03-17T00:13:00.000Z"
    session.attentionMessage = "Choose the release target"
    session.lastTurnFailedAt = "2026-03-17T00:14:00.000Z"
    session.lastActivityAt = "2026-03-17T00:15:30.000Z"
    session.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: "2026-03-17T00:15:00.000Z"
    )
    session.activityStatusChangedAt = "2026-03-17T00:16:00.000Z"
    var outputlessSession = session
    outputlessSession.id = "session-no-output"
    outputlessSession.startedAt = "2026-03-17T00:00:00.000Z"
    outputlessSession.lastActivityAt = nil
    outputlessSession.activityStatus = nil
    outputlessSession.activityStatusChangedAt = nil
    try database.replaceTerminalSessions([session, outputlessSession])

    let stored = try XCTUnwrap(database.fetchSessions().first)
    XCTAssertEqual(stored.chatSessionId, "chat-abc")
    XCTAssertEqual(stored.settledAt, "2026-03-17T00:12:00.000Z")
    XCTAssertEqual(stored.statusNote, "Finished the mobile mirror")
    XCTAssertEqual(stored.attentionRequestedAt, "2026-03-17T00:13:00.000Z")
    XCTAssertEqual(stored.attentionMessage, "Choose the release target")
    XCTAssertEqual(stored.lastTurnFailedAt, "2026-03-17T00:14:00.000Z")
    XCTAssertEqual(stored.lastActivityAt, "2026-03-17T00:15:30.000Z")
    XCTAssertNil(database.fetchSession(id: "session-no-output")?.lastActivityAt)
    XCTAssertEqual(stored.activityStatus?.value, "testing")
    XCTAssertEqual(stored.activityStatus?.source, "agent")
    XCTAssertEqual(stored.activityStatusChangedAt, "2026-03-17T00:16:00.000Z")

    // Round-trip via JSON to confirm the wire-format Codable layer preserves the field too.
    let encoded = try JSONEncoder().encode(stored)
    let decoded = try JSONDecoder().decode(TerminalSessionSummary.self, from: encoded)
    XCTAssertEqual(decoded.chatSessionId, "chat-abc")
    XCTAssertEqual(decoded.settledAt, stored.settledAt)
    XCTAssertEqual(decoded.statusNote, stored.statusNote)
    XCTAssertEqual(decoded.attentionRequestedAt, stored.attentionRequestedAt)
    XCTAssertEqual(decoded.attentionMessage, stored.attentionMessage)
    XCTAssertEqual(decoded.lastTurnFailedAt, stored.lastTurnFailedAt)
    XCTAssertEqual(decoded.lastActivityAt, stored.lastActivityAt)
    XCTAssertEqual(decoded.activityStatus, stored.activityStatus)
    XCTAssertEqual(decoded.activityStatusChangedAt, stored.activityStatusChangedAt)

    // Decoding a payload that omits the new field (older desktop builds) still succeeds.
    let legacyJson = """
    {
      "id": "legacy-session",
      "laneId": "lane-primary",
      "laneName": "Primary",
      "tracked": true,
      "pinned": false,
      "title": "Legacy",
      "status": "running",
      "startedAt": "2026-03-17T00:10:00.000Z",
      "transcriptPath": "/tmp/legacy.log",
      "runtimeState": "running"
    }
    """
    let legacy = try JSONDecoder().decode(TerminalSessionSummary.self, from: Data(legacyJson.utf8))
    XCTAssertNil(legacy.chatSessionId)
    XCTAssertNil(legacy.settledAt)
    XCTAssertNil(legacy.statusNote)
    XCTAssertNil(legacy.attentionRequestedAt)
    XCTAssertNil(legacy.attentionMessage)
    XCTAssertNil(legacy.lastTurnFailedAt)
    XCTAssertNil(legacy.lastActivityAt)
    XCTAssertNil(legacy.activityStatus)
    XCTAssertNil(legacy.activityStatusChangedAt)

    database.close()
  }

  func testDatabaseMigratesLegacyTerminalSessionsSchemaToStoreLaneName() throws {
    let baseURL = makeTemporaryDirectory()
    let database = DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      create table if not exists lanes (
        id text primary key,
        project_id text not null,
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        status text not null,
        created_at text not null,
        archived_at text
      );
      create table if not exists terminal_sessions (
        id text primary key,
        lane_id text not null,
        pty_id text,
        tracked integer not null default 1,
        goal text,
        tool_type text,
        pinned integer not null default 0,
        title text not null,
        started_at text not null,
        ended_at text,
        exit_code integer,
        transcript_path text not null,
        head_sha_start text,
        head_sha_end text,
        status text not null,
        last_output_preview text,
        last_output_at text,
        summary text,
        resume_command text
      );
    """)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      )
    """)
    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path, status, created_at, archived_at
      ) values (
        'lane-primary', 'project-1', 'Primary', null, 'primary', 'main', 'main', '/tmp/project', 'active', '2026-03-17T00:00:00.000Z', null
      )
    """)
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-1",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: nil,
        tracked: true,
        pinned: false,
        goal: nil,
        toolType: nil,
        title: "npm test",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: nil,
        exitCode: nil,
        transcriptPath: "/tmp/session-1.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: nil,
        summary: nil,
        runtimeState: "running",
        resumeCommand: nil
      ),
    ])

    XCTAssertEqual(database.fetchSessions().first?.laneName, "Primary")
    database.close()
  }

  func testDatabaseFetchSessionsHidesSessionsWhenLaneRowIsMissing() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replaceTerminalSessions([
      TerminalSessionSummary(
        id: "session-1",
        laneId: "lane-primary",
        laneName: "Primary",
        ptyId: "pty-1",
        tracked: true,
        pinned: false,
        goal: nil,
        toolType: "shell",
        title: "npm test",
        status: "exited",
        startedAt: "2026-03-17T00:10:00.000Z",
        endedAt: "2026-03-17T00:11:00.000Z",
        exitCode: 0,
        transcriptPath: "/tmp/session-1.log",
        headShaStart: nil,
        headShaEnd: nil,
        lastOutputPreview: "done",
        summary: "done",
        runtimeState: "exited",
        resumeCommand: nil
      ),
    ])
    try database.executeSqlForTesting("delete from lanes where id = 'lane-primary';")

    let sessions = database.fetchSessions()
    XCTAssertEqual(sessions.count, 0)
    database.close()
  }

  func testDatabaseReplacePullRequestHydrationHydratesSummariesAndSnapshots() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(
        refreshedCount: 1,
        prs: [
          PrSummary(
            id: "pr-1",
            laneId: "lane-primary",
            projectId: "project-1",
            repoOwner: "arul",
            repoName: "ade",
            githubPrNumber: 42,
            githubUrl: "https://github.com/arul/ade/pull/42",
            githubNodeId: "node-42",
            title: "Fix mobile hydration",
            state: "open",
            baseBranch: "main",
            headBranch: "ade/mobile-hydration",
            checksStatus: "pending",
            reviewStatus: "requested",
            additions: 12,
            deletions: 4,
            lastSyncedAt: "2026-03-17T00:10:00.000Z",
            createdAt: "2026-03-17T00:10:00.000Z",
            updatedAt: "2026-03-17T00:10:00.000Z",
            mergedAt: "2026-03-17T00:11:00.000Z",
            stack: GitHubPrStackMembership(
              id: "stack-81",
              number: 81,
              size: 3,
              position: 2,
              baseBranch: "main"
            )
          ),
        ],
        snapshots: [
          PullRequestSnapshotHydration(
            prId: "pr-1",
            detail: PrDetail(
              prId: "pr-1",
              body: "Hydration fix",
              assignees: [],
              author: PrUser(login: "arul", avatarUrl: nil),
              isDraft: false,
              labels: [],
              requestedReviewers: [],
              milestone: nil,
              linkedIssues: []
            ),
            status: PrStatus(
              prId: "pr-1",
              state: "open",
              checksStatus: "pending",
              reviewStatus: "requested",
              isMergeable: true,
              mergeConflicts: false,
              behindBaseBy: 0
            ),
            checks: [],
            reviews: [],
            comments: [],
            files: [],
            updatedAt: "2026-03-17T00:10:00.000Z"
          ),
        ]
      )
    )

    let prs = database.fetchPullRequests()
    XCTAssertEqual(prs.count, 1)
    XCTAssertEqual(prs.first?.id, "pr-1")
    XCTAssertEqual(prs.first?.title, "Fix mobile hydration")
    XCTAssertEqual(prs.first?.mergedAt, "2026-03-17T00:11:00.000Z")
    XCTAssertEqual(prs.first?.stack?.position, 2)
    XCTAssertEqual(database.fetchPullRequestListItems().first?.stack?.number, 81)
    XCTAssertEqual(database.fetchPullRequestSnapshot(prId: "pr-1")?.status?.isMergeable, true)

    var legacySummary = try XCTUnwrap(prs.first)
    legacySummary.mergedAt = nil
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [legacySummary], snapshots: [])
    )
    XCTAssertEqual(
      database.fetchPullRequests().first?.mergedAt,
      "2026-03-17T00:11:00.000Z",
      "Legacy hosts that omit mergedAt must not erase a timestamp already received through sync."
    )
    database.close()
  }

  func testDatabaseReplacePullRequestHydrationSkipsPrsUntilLaneRowsArrive() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      );
    """)

    let payload = PullRequestRefreshPayload(
      refreshedCount: 1,
      prs: [
        PrSummary(
          id: "pr-before-lane",
          laneId: "lane-primary",
          projectId: "project-1",
          repoOwner: "arul",
          repoName: "ade",
          githubPrNumber: 43,
          githubUrl: "https://github.com/arul/ade/pull/43",
          githubNodeId: nil,
          title: "Arrives before lane",
          state: "open",
          baseBranch: "main",
          headBranch: "ade/mobile-pr-before-lane",
          checksStatus: "pending",
          reviewStatus: "requested",
          additions: 5,
          deletions: 1,
          lastSyncedAt: "2026-03-17T00:10:00.000Z",
          createdAt: "2026-03-17T00:10:00.000Z",
          updatedAt: "2026-03-17T00:10:00.000Z"
        ),
      ],
      snapshots: [
        PullRequestSnapshotHydration(
          prId: "pr-before-lane",
          detail: nil,
          status: PrStatus(
            prId: "pr-before-lane",
            state: "open",
            checksStatus: "pending",
            reviewStatus: "requested",
            isMergeable: true,
            mergeConflicts: false,
            behindBaseBy: 0
          ),
          checks: [],
          reviews: [],
          comments: [],
          files: [],
          updatedAt: "2026-03-17T00:10:00.000Z"
        ),
      ]
    )

    XCTAssertNoThrow(try database.replacePullRequestHydration(payload))
    XCTAssertTrue(database.fetchPullRequests().isEmpty)
    XCTAssertNil(database.fetchPullRequestSnapshot(prId: "pr-before-lane"))

    try database.executeSqlForTesting("""
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values (
        'lane-primary', 'project-1', 'Primary', null, 'primary', 'main', 'main', '/tmp/project',
        null, 1, null, null, null, null, null,
        'active', '2026-03-17T00:00:00.000Z', null
      );
    """)

    try database.replacePullRequestHydration(payload)
    XCTAssertEqual(database.fetchPullRequests().map(\.id), ["pr-before-lane"])
    XCTAssertEqual(database.fetchPullRequestSnapshot(prId: "pr-before-lane")?.status?.isMergeable, true)
    database.close()
  }

  func testDatabaseReplacePullRequestHydrationTargetedRefreshDoesNotPruneOtherPullRequests() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)

    func summary(id: String, number: Int, title: String, updatedAt: String) -> PrSummary {
      PrSummary(
        id: id,
        laneId: "lane-primary",
        projectId: "project-1",
        repoOwner: "arul",
        repoName: "ade",
        githubPrNumber: number,
        githubUrl: "https://github.com/arul/ade/pull/\(number)",
        githubNodeId: nil,
        title: title,
        state: "open",
        baseBranch: "main",
        headBranch: "ade/\(id)",
        checksStatus: "pending",
        reviewStatus: "requested",
        additions: 5,
        deletions: 1,
        lastSyncedAt: updatedAt,
        createdAt: "2026-03-17T00:10:00.000Z",
        updatedAt: updatedAt
      )
    }

    func snapshot(prId: String, isMergeable: Bool, updatedAt: String) -> PullRequestSnapshotHydration {
      PullRequestSnapshotHydration(
        prId: prId,
        detail: nil,
        status: PrStatus(
          prId: prId,
          state: "open",
          checksStatus: "pending",
          reviewStatus: "requested",
          isMergeable: isMergeable,
          mergeConflicts: false,
          behindBaseBy: 0
        ),
        checks: [],
        reviews: [],
        comments: [],
        files: [],
        updatedAt: updatedAt
      )
    }

    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(
        refreshedCount: 2,
        prs: [
          summary(id: "pr-one", number: 41, title: "One", updatedAt: "2026-03-17T00:10:00.000Z"),
          summary(id: "pr-two", number: 42, title: "Two", updatedAt: "2026-03-17T00:11:00.000Z"),
        ],
        snapshots: [
          snapshot(prId: "pr-one", isMergeable: true, updatedAt: "2026-03-17T00:10:00.000Z"),
          snapshot(prId: "pr-two", isMergeable: true, updatedAt: "2026-03-17T00:11:00.000Z"),
        ]
      )
    )

    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(
        refreshedCount: 1,
        prs: [
          summary(id: "pr-one", number: 41, title: "One updated", updatedAt: "2026-03-17T00:12:00.000Z"),
        ],
        snapshots: [
          snapshot(prId: "pr-one", isMergeable: false, updatedAt: "2026-03-17T00:12:00.000Z"),
        ]
      ),
      pruneStale: false
    )

    let prs = database.fetchPullRequests()
    XCTAssertEqual(Set(prs.map(\.id)), Set(["pr-one", "pr-two"]))
    XCTAssertEqual(prs.first(where: { $0.id == "pr-one" })?.title, "One updated")
    XCTAssertEqual(database.fetchPullRequestSnapshot(prId: "pr-one")?.status?.isMergeable, false)
    XCTAssertEqual(database.fetchPullRequestSnapshot(prId: "pr-two")?.status?.isMergeable, true)
    database.close()
  }

  func testDatabaseReplacePullRequestHydrationScopesPayloadToActiveProject() throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    try insertHydrationProjectGraph(into: database)
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(
        refreshedCount: 1,
        prs: [
          PrSummary(
            id: "pr-host-project",
            laneId: "lane-primary",
            projectId: "host-db-project",
            repoOwner: "arul",
            repoName: "ade",
            githubPrNumber: 99,
            githubUrl: "https://github.com/arul/ade/pull/99",
            githubNodeId: nil,
            title: "Scope to mobile active project",
            state: "open",
            baseBranch: "main",
            headBranch: "ade/scope-pr",
            checksStatus: "failing",
            reviewStatus: "pending",
            additions: 1,
            deletions: 0,
            lastSyncedAt: nil,
            createdAt: "2026-03-17T00:10:00.000Z",
            updatedAt: "2026-03-17T00:10:00.000Z"
          ),
        ],
        snapshots: []
      )
    )

    let prs = database.fetchPullRequests()
    XCTAssertEqual(prs.map(\.id), ["pr-host-project"])
    XCTAssertEqual(prs.first?.projectId, "project-1")

    database.close()
  }

  @MainActor
  func testRemoteCommandPolicyQueuesLaneArchiveButRejectsLiveOnlyLaneDetail() async throws {
    let baseURL = makeTemporaryDirectory()
    let database = makeControllerHydrationDatabase(baseURL: baseURL)
    XCTAssertNil(database.initializationError)

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "lanes.archive",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
      SyncRemoteCommandDescriptor(
        action: "lanes.getDetail",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: "ade.sync.remoteCommandDescriptors")
    defer {
      UserDefaults.standard.removeObject(forKey: "ade.sync.remoteCommandDescriptors")
      database.close()
    }

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-one")
    try await service.archiveLane("lane-child")
    XCTAssertEqual(service.pendingOperationCount, 1)

    do {
      _ = try await service.refreshLaneDetail(laneId: "lane-child")
      XCTFail("Expected live-only lane detail refresh to fail while offline.")
    } catch {
      XCTAssertEqual((error as NSError).localizedDescription, "This action requires a live connection to the machine.")
    }
  }

  @MainActor
  func testRemoteCommandPolicyQueuesChatSendWhenOffline() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "chat.send",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.disconnect()

    let delivery = try await service.sendChatMessage(sessionId: "chat-1", text: "keep this draft moving")

    XCTAssertEqual(delivery, .queued(steerId: nil))
    let queued = service.pendingOperationsForTesting()
    XCTAssertEqual(service.pendingOperationCount, 1)
    XCTAssertEqual(queued.count, 1)
    XCTAssertEqual(queued.first?.kind, "command")
    XCTAssertEqual(queued.first?.action, "chat.send")
  }

  @MainActor
  func testPersonalChatSendQueuesWithoutFallingBackToActiveProject() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "personalChats.send",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-active", rootPath: "/tmp/project-active")
    service.setPersonalChatScope(sessionId: "personal-1")
    service.disconnect()

    let delivery = try await service.sendChatMessage(sessionId: "personal-1", text: "projectless prompt")

    XCTAssertEqual(delivery, .queued(steerId: nil))
    let queued = service.pendingOperationsForTesting()
    XCTAssertEqual(queued.count, 1)
    XCTAssertEqual(queued.first?.action, "personalChats.send")
    XCTAssertNil(queued.first?.projectId)
    XCTAssertNil(queued.first?.projectRootPath)
    XCTAssertEqual(queued.first?.fallbackToActiveProjectScope, false)
  }

  @MainActor
  func testPersonalChatCreateRemainsLiveOnlyAndNeverQueuesOffline() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "personalChats.create",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.disconnect()

    XCTAssertFalse(service.canInvokeRemoteAction("personalChats.create"))
    do {
      _ = try await service.createPersonalChat(
        provider: "claude",
        model: "claude-sonnet-5",
        kickoffText: "Do not duplicate this chat"
      )
      XCTFail("Expected projectless chat creation to require a live machine.")
    } catch {
      XCTAssertEqual(error.localizedDescription, "This action requires a live connection to the machine.")
    }
    XCTAssertEqual(service.pendingOperationCount, 0)
    XCTAssertTrue(service.pendingOperationsForTesting().isEmpty)
    XCTAssertTrue(service.personalChatSessions.isEmpty)
  }

  func testRemoteCommandDescriptorDecodesRuntimeScope() throws {
    let data = Data(#"{"action":"personalChats.list","scope":"runtime","policy":{"viewerAllowed":true,"queueable":false}}"#.utf8)
    let descriptor = try JSONDecoder().decode(SyncRemoteCommandDescriptor.self, from: data)

    XCTAssertEqual(descriptor.action, "personalChats.list")
    XCTAssertEqual(descriptor.scope, "runtime")
    XCTAssertEqual(descriptor.policy.queueable, false)
  }

  @MainActor
  func testPersonalChatSubscriptionCarriesRuntimeScope() async throws {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.disconnect()
    service.setPersonalChatScope(sessionId: "personal-stream")

    try await service.subscribeToChatEvents(sessionId: "personal-stream")

    let payload = try XCTUnwrap(service.chatSubscriptionPayloads().first)
    XCTAssertEqual(payload["sessionId"] as? String, "personal-stream")
    XCTAssertEqual(payload["chatScope"] as? String, "personal")
    XCTAssertNil(payload["projectId"])
    XCTAssertNil(payload["projectRootPath"])
  }

  @MainActor
  func testPersonalChatMapsProjectHistoryCapabilitiesToRuntimeActionNames() throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "personalChats.read",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
      SyncRemoteCommandDescriptor(
        action: "personalChats.getEventHistory",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
      SyncRemoteCommandDescriptor(
        action: "personalChats.getEventHistoryPage",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
      SyncRemoteCommandDescriptor(
        action: "personalChats.cancelScheduledWork",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
      SyncRemoteCommandDescriptor(
        action: "personalChats.createScheduledWork",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: false, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
      SyncRemoteCommandDescriptor(
        action: "personalChats.setScheduledWorkPaused",
        scope: "runtime",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: false)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.setPersonalChatScope(sessionId: "personal-history")

    XCTAssertTrue(service.supportsChatRemoteAction("chat.getTranscript", sessionId: "personal-history"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.getChatEventHistory", sessionId: "personal-history"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.getChatEventHistoryPage", sessionId: "personal-history"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.cancelScheduledWork", sessionId: "personal-history"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.createScheduledWork", sessionId: "personal-history"))
    XCTAssertTrue(service.supportsChatRemoteAction("chat.setScheduledWorkPaused", sessionId: "personal-history"))
    XCTAssertFalse(service.canInvokeRemoteAction("personalChats.createScheduledWork"))
  }

  @MainActor
  func testFireAndForgetRemoteCommandQueuesWithStableCommandIdWhenOffline() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    let pendingOperationsKey = "ade.sync.pendingOperations"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
      UserDefaults.standard.removeObject(forKey: pendingOperationsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "chat.approve",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let delivery = await service.sendRemoteCommand(.approveSession, payload: [
      "sessionId": "session-1",
      "itemId": "approval-1",
    ])

    XCTAssertEqual(delivery, .queued)
    let queued = service.pendingOperationsForTesting()
    XCTAssertEqual(service.pendingOperationCount, 1)
    XCTAssertEqual(queued.count, 1)
    XCTAssertEqual(queued.first?.kind, "command")
    XCTAssertEqual(queued.first?.action, "chat.approve")
    XCTAssertTrue(queued.first?.id.hasPrefix("ios-") == true)
  }

  @MainActor
  func testFireAndForgetRemoteCommandDropsLocallyWhenHostDoesNotAdvertiseAction() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    }

    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let delivery = await service.sendRemoteCommand(.approveSession, payload: [
      "sessionId": "session-1",
      "itemId": "approval-1",
    ])

    XCTAssertEqual(
      delivery,
      .dropped("This action is not available on this machine version. Update DAEX on the machine and reconnect.")
    )
    XCTAssertEqual(service.pendingOperationCount, 0)
  }

  @MainActor
  func testFireAndForgetRemoteCommandDropsLocallyWhenViewerPolicyDeniesAction() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer {
      UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    }

    let descriptors = [
      SyncRemoteCommandDescriptor(
        action: "chat.approve",
        policy: SyncRemoteCommandPolicy(viewerAllowed: false, requiresApproval: nil, localOnly: nil, queueable: true)
      ),
    ]
    UserDefaults.standard.set(try JSONEncoder().encode(descriptors), forKey: remoteCommandDescriptorsKey)

    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let delivery = await service.sendRemoteCommand(.approveSession, payload: [
      "sessionId": "session-1",
      "itemId": "approval-1",
    ])

    XCTAssertEqual(
      delivery,
      .dropped("This action is not available from a viewer device.")
    )
    XCTAssertEqual(service.pendingOperationCount, 0)
    XCTAssertTrue(service.pendingOperationsForTesting().isEmpty)
  }

  @MainActor
  func testCodexRecoveryIsGatedWhenLegacyHostDoesNotAdvertiseAction() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.disconnect()

    do {
      _ = try await service.recoverCodexTurn(
        sessionId: "chat-legacy",
        turnId: "turn-1",
        action: "wait"
      )
      XCTFail("Expected recovery to be rejected before an unsupported command is sent.")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("not available on this machine version"))
    }
    XCTAssertFalse(service.supportsRemoteAction("chat.recoverTurn"))
    XCTAssertFalse(service.supportsRemoteAction("chat.recoverCodexTurn"))
    XCTAssertEqual(service.pendingOperationCount, 0)
  }

  func testRecoveryActionSelectionPrefersProviderNeutralContract() {
    XCTAssertEqual(syncProviderNeutralRecoveryAction("wait"), "wait")
    XCTAssertEqual(syncProviderNeutralRecoveryAction("steer"), "nudge")
    XCTAssertEqual(
      syncProviderNeutralRecoveryAction("interrupt_retry_same_thread"),
      "retry_same_runtime"
    )
    XCTAssertEqual(
      syncProviderNeutralRecoveryAction("restart_resume_thread"),
      "restart_resume"
    )
    XCTAssertNil(syncProviderNeutralRecoveryAction("unknown"))

    XCTAssertEqual(
      syncPreferredRecoveryActionName(
        supportsProviderNeutral: true,
        supportsLegacyCodex: true
      ),
      "chat.recoverTurn"
    )
    XCTAssertEqual(
      syncPreferredRecoveryActionName(
        supportsProviderNeutral: false,
        supportsLegacyCodex: true
      ),
      "chat.recoverCodexTurn"
    )
    XCTAssertNil(syncPreferredRecoveryActionName(
      supportsProviderNeutral: false,
      supportsLegacyCodex: false
    ))
    XCTAssertEqual(
      syncPreferredRecoveryActionName(
        supportsProviderNeutral: true,
        supportsLegacyCodex: true,
        providerNeutralActionName: "personalChats.recoverTurn",
        legacyCodexActionName: "personalChats.recoverCodexTurn"
      ),
      "personalChats.recoverTurn"
    )
  }

  @MainActor
  func testUnprocessedMessageResolutionIsGatedWithoutAdvertisedCapability() async throws {
    let remoteCommandDescriptorsKey = "ade.sync.remoteCommandDescriptors"
    UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey)
    defer { UserDefaults.standard.removeObject(forKey: remoteCommandDescriptorsKey) }

    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.disconnect()

    do {
      _ = try await service.resolveUnprocessedMessage(
        sessionId: "chat-legacy",
        steerId: "steer-1",
        action: "run_next"
      )
      XCTFail("Expected resolution to be rejected before an unsupported command is sent.")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("not available on this machine version"))
    }
    XCTAssertFalse(service.supportsRemoteAction("chat.resolveUnprocessedMessage"))
    XCTAssertEqual(service.pendingOperationCount, 0)
  }

  @MainActor
  func testIntentCommandRegistryQueuesCommandsUntilBridgeRegisters() async {
    ADEIntentCommandRegistry.resetForTesting()
    defer { ADEIntentCommandRegistry.resetForTesting() }

    await ADEIntentCommandRegistry.dispatch(.retryPrChecks, payload: [
      "prNumber": 42,
      "prId": "pr_42",
    ])

    XCTAssertNotNil(ADESharedContainer.defaults.data(forKey: ADEIntentCommandRegistry.pendingCommandsKey))

    let recorder = IntentCommandRecorder()
    ADEIntentCommandRegistry.register(recorder)
    await ADEIntentCommandRegistry.drainPendingCommands()

    XCTAssertNil(ADESharedContainer.defaults.data(forKey: ADEIntentCommandRegistry.pendingCommandsKey))
    XCTAssertEqual(recorder.commands.count, 1)
    XCTAssertEqual(recorder.commands.first?.kind, .retryPrChecks)
    XCTAssertEqual(recorder.commands.first?.payload["prNumber"], "42")
    XCTAssertEqual(recorder.commands.first?.payload["prId"], "pr_42")
  }

  func testAgentRunsContentStateDecodesOptionalItemId() throws {
    // The brain stamps `itemId` only on rows blocked on approval; older payloads
    // omit it. The lenient decoder must keep both shapes working so the lock-
    // screen Approve/Deny intents resolve the right pending request.
    let json = Data("""
    {
      "updatedAt": 1720000000,
      "activeCount": 2,
      "runs": [
        { "id": "c", "title": "Release checklist", "phase": "waiting_for_approval", "itemId": "item_release_push", "accountMachineKey": "machine-studio" },
        { "id": "a", "title": "Refactor sync transport", "phase": "running" }
      ]
    }
    """.utf8)

    let state = try JSONDecoder().decode(ADEAgentRunsAttributes.ContentState.self, from: json)
    XCTAssertEqual(state.runs.count, 2)
    XCTAssertEqual(state.runs[0].resolvedPhase, .waitingForApproval)
    XCTAssertEqual(state.runs[0].itemId, "item_release_push")
    XCTAssertEqual(state.runs[0].accountMachineKey, "machine-studio")
    XCTAssertEqual(
      state.runs[0].deepLinkURL?.absoluteString,
      "ade://session/c?item=item_release_push&accountMachineKey=machine-studio"
    )
    XCTAssertNil(state.runs[1].itemId, "runs without an itemId key decode to nil")
    XCTAssertNil(state.runs[1].accountMachineKey)
  }

  func testAgentRunPhaseRawValuesArePinnedToThePushWireFormat() {
    // These slugs are the Live Activity / APNs wire format sent by every
    // desktop version already in the field. Presentation may change; renaming
    // a raw value would silently downgrade real payloads to `.running`.
    XCTAssertEqual(
      AgentRunPhase.allCases.map(\.rawValue),
      ["starting", "running", "waiting_for_approval", "waiting_for_input", "completed", "failed", "stale"]
    )
  }

  @MainActor
  func testSyncMergedRelayCandidatesFoldsAdvertisedFreshestFirst() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))

    // A host-advertised relay URL is folded to the FRONT (freshest first) and
    // deduped against the existing saved list.
    XCTAssertEqual(
      service.syncMergedRelayCandidates(
        advertised: "wss://relay.ade.dev/connect/new",
        existing: ["wss://relay.ade.dev/connect/old", "wss://relay.ade.dev/connect/new"]
      ),
      ["wss://relay.ade.dev/connect/new", "wss://relay.ade.dev/connect/old"],
      "advertised URL leads, duplicate of it is dropped from the tail"
    )

    // Nil advertised keeps the existing list, filtered to real wss routes.
    XCTAssertEqual(
      service.syncMergedRelayCandidates(
        advertised: nil,
        existing: ["wss://relay.ade.dev/connect/a", "192.168.1.5:8787"]
      ),
      ["wss://relay.ade.dev/connect/a"],
      "nil advertised preserves existing relay routes, non-wss entries filtered out"
    )

    // A non-wss advertised value is treated as absent — never wipes saved routes.
    XCTAssertEqual(
      service.syncMergedRelayCandidates(
        advertised: "192.168.1.5:8787",
        existing: ["wss://relay.ade.dev/connect/a"]
      ),
      ["wss://relay.ade.dev/connect/a"],
      "invalid advertised route is ignored, existing preserved"
    )

    // The merged list is capped at 3, keeping the freshest (advertised + head).
    XCTAssertEqual(
      service.syncMergedRelayCandidates(
        advertised: "wss://relay.ade.dev/connect/z",
        existing: [
          "wss://relay.ade.dev/connect/a",
          "wss://relay.ade.dev/connect/b",
          "wss://relay.ade.dev/connect/c",
        ]
      ),
      [
        "wss://relay.ade.dev/connect/z",
        "wss://relay.ade.dev/connect/a",
        "wss://relay.ade.dev/connect/b",
      ],
      "cap at 3 keeps the advertised URL and the two freshest existing routes"
    )

    // Empty inputs yield an empty list (caller stores nil).
    XCTAssertTrue(service.syncMergedRelayCandidates(advertised: nil, existing: nil).isEmpty)
  }

  // MARK: - ADE-135: nothing verified the commit

  /// Older brains send neither `checks_reason` nor `checks_missing_required`, and
  /// never send `not_run`. Decoding must not fail and must not invent a verdict.
  func testPrStatusDecodesWithoutAde135FieldsFromOlderHosts() throws {
    let json = """
    {"prId":"pr-1","state":"open","checksStatus":"passing","reviewStatus":"approved",
     "isMergeable":true,"mergeConflicts":false,"behindBaseBy":0}
    """
    let status = try JSONDecoder().decode(PrStatus.self, from: Data(json.utf8))

    XCTAssertEqual(status.checksStatus, "passing")
    XCTAssertNil(status.checksReason)
    XCTAssertNil(status.checksMissingRequired)
  }

  func testPrStatusDecodesAde135FieldsWhenPresent() throws {
    let json = """
    {"prId":"pr-988","state":"open","checksStatus":"not_run",
     "checksReason":"3 checks reported, none from a CI provider.",
     "checksMissingRequired":["CI / build","CI / test"],
     "reviewStatus":"approved","isMergeable":true,"mergeConflicts":false,"behindBaseBy":0}
    """
    let status = try JSONDecoder().decode(PrStatus.self, from: Data(json.utf8))

    XCTAssertEqual(status.checksStatus, "not_run")
    XCTAssertEqual(status.checksReason, "3 checks reported, none from a CI provider.")
    // Declaration order is the ruleset's order and is never sorted.
    XCTAssertEqual(status.checksMissingRequired, ["CI / build", "CI / test"])
  }

  func testLaneAllowsLiveActionsRequiresConnectedAndReadyState() {
    XCTAssertTrue(
      laneAllowsLiveActions(
        connectionState: .connected,
        laneStatus: SyncDomainStatus(phase: .ready, lastError: nil)
      )
    )
    XCTAssertFalse(
      laneAllowsLiveActions(
        connectionState: .connecting,
        laneStatus: SyncDomainStatus(phase: .ready, lastError: nil)
      )
    )
    XCTAssertFalse(
      laneAllowsLiveActions(
        connectionState: .connected,
        laneStatus: SyncDomainStatus(phase: .hydrating, lastError: nil)
      )
    )
  }

  func testWorkChatQueuedSendRequiresLiveSession() {
    XCTAssertTrue(
      workChatCanSendMessages(
        isLive: true,
        hostReachable: false,
        chatSendQueueable: true
      )
    )
    XCTAssertTrue(
      workChatSendWillQueueMessage(
        isLive: true,
        hostReachable: false,
        chatSendQueueable: true
      )
    )
    XCTAssertFalse(
      workChatCanSendMessages(
        isLive: false,
        hostReachable: false,
        chatSendQueueable: true
      )
    )
    XCTAssertFalse(
      workChatSendWillQueueMessage(
        isLive: false,
        hostReachable: false,
        chatSendQueueable: true
      )
    )
    XCTAssertTrue(
      workChatCanSendMessages(
        isLive: true,
        hostReachable: true,
        chatSendQueueable: false
      )
    )
    XCTAssertFalse(
      workChatSendWillQueueMessage(
        isLive: true,
        hostReachable: true,
        chatSendQueueable: true
      )
    )
  }

  func testWorkChatActiveTurnUsesSteerAndPerProviderManualDispatch() {
    let activeSummary = makeAgentChatSessionSummary(provider: "codex", status: "active")
    XCTAssertTrue(workChatShouldSteerActiveTurn(session: nil, summary: activeSummary))

    let idleSummary = makeAgentChatSessionSummary(provider: "codex", status: "idle")
    XCTAssertFalse(workChatShouldSteerActiveTurn(session: nil, summary: idleSummary))

    let runningTerminal = makeTerminalSessionSummary(toolType: "codex-chat", runtimeState: "running", status: "running")
    XCTAssertTrue(workChatShouldSteerActiveTurn(session: runningTerminal, summary: nil))

    // Claude can promote a staged row either way, and so can Cursor since
    // `Run.steer()` arrived in @cursor/sdk 1.0.31. Codex folds a `turn/steer`
    // request into the running turn, so it promotes inline but never
    // interrupts. `atomicDispatchModes` drops `.queue`, which is staging, not a
    // promotion target.
    let claudeSummary = makeAgentChatSessionSummary(provider: "claude", status: "active")
    XCTAssertEqual(workChatManualSteerDispatchModes(session: nil, summary: claudeSummary, hostSupportsOpenCodeSteer: true), [.inline, .interrupt])
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: makeTerminalSessionSummary(toolType: "claude-chat"), summary: nil, hostSupportsOpenCodeSteer: true),
      [.inline, .interrupt]
    )
    XCTAssertEqual(workChatManualSteerDispatchModes(session: nil, summary: activeSummary, hostSupportsOpenCodeSteer: true), [.inline])
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: makeTerminalSessionSummary(toolType: "codex-chat"), summary: nil, hostSupportsOpenCodeSteer: true),
      [.inline]
    )
    XCTAssertEqual(
      workChatManualSteerDispatchModes(
        session: makeTerminalSessionSummary(toolType: "cursor"),
        summary: nil,
        hostSupportsOpenCodeSteer: true
      ),
      [.inline, .interrupt]
    )
    let openCodeSummary = makeAgentChatSessionSummary(provider: "opencode", status: "active")
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: nil, summary: openCodeSummary, hostSupportsOpenCodeSteer: true),
      [.inline]
    )
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: nil, summary: openCodeSummary, hostSupportsOpenCodeSteer: false),
      []
    )
    var cursorCloudSummary = makeAgentChatSessionSummary(provider: "cursor", status: "active")
    cursorCloudSummary.cursorCloudAgentId = "cloud-agent-1"
    // SDK 1.5.2 steers a Cursor Cloud run too, so a cloud chat keeps inline.
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: nil, summary: cursorCloudSummary, hostSupportsOpenCodeSteer: true),
      [.inline, .interrupt]
    )
    // Host pin wins: leftover agent id on a local session must keep inline.
    cursorCloudSummary.cursorRuntime = "local"
    XCTAssertEqual(
      workChatManualSteerDispatchModes(session: nil, summary: cursorCloudSummary, hostSupportsOpenCodeSteer: true),
      [.inline, .interrupt]
    )
    XCTAssertEqual(workChatManualSteerDispatchModes(session: nil, summary: nil, hostSupportsOpenCodeSteer: true), [])
  }

  /// The mode the user picked has to ride `chat.steer` itself. When it did not,
  /// the message was staged first and promoted by a second round-trip — and the
  /// branch that resends after a "turn already active" rejection never made that
  /// second call, so a Send-now tap silently became a queued message.
  func testWorkChatAtomicSteerDispatchModeMatchesDesktopValues() {
    let claudeModes = WorkActiveSendCapability.forProvider("claude").atomicDispatchModes

    XCTAssertEqual(
      workChatAtomicSteerDispatchMode(deliveryMode: .inline, dispatchModes: claudeModes),
      "inline"
    )
    XCTAssertEqual(
      workChatAtomicSteerDispatchMode(deliveryMode: .interrupt, dispatchModes: claudeModes),
      "interrupt"
    )
    // Queue is the absence of an atomic dispatch, not a third wire value.
    XCTAssertNil(workChatAtomicSteerDispatchMode(deliveryMode: .queue, dispatchModes: claudeModes))

    // Cursor honors both atomic modes now, so neither one may be dropped on the
    // way to the host.
    let cursorModes = WorkActiveSendCapability.forProvider("cursor").atomicDispatchModes
    XCTAssertEqual(
      workChatAtomicSteerDispatchMode(deliveryMode: .interrupt, dispatchModes: cursorModes),
      "interrupt"
    )
    XCTAssertEqual(
      workChatAtomicSteerDispatchMode(deliveryMode: .inline, dispatchModes: cursorModes),
      "inline"
    )

    // Codex is the mirror of Cursor: it has inline and no interrupt.
    let codexModes = WorkActiveSendCapability.forProvider("codex").atomicDispatchModes
    XCTAssertEqual(
      workChatAtomicSteerDispatchMode(deliveryMode: .inline, dispatchModes: codexModes),
      "inline"
    )
    XCTAssertNil(workChatAtomicSteerDispatchMode(deliveryMode: .interrupt, dispatchModes: codexModes))

    // An empty list is what a host that predates `chat.dispatchSteer` resolves
    // to — the gate the composer and the staged strip share. The steer goes out
    // plain either way.
    XCTAssertNil(workChatAtomicSteerDispatchMode(deliveryMode: .inline, dispatchModes: []))
    XCTAssertNil(workChatAtomicSteerDispatchMode(deliveryMode: .interrupt, dispatchModes: []))
  }

  /// The host validates `dispatchMode` as a string literal, so the field has to
  /// be absent — not null, not "queue" — for a plain staged steer.
  func testAgentChatSteerRequestEncodesDispatchModeOnlyWhenSet() throws {
    let encoder = JSONEncoder()

    let plain = try XCTUnwrap(
      try JSONSerialization.jsonObject(
        with: encoder.encode(AgentChatSteerRequest(sessionId: "chat-1", text: "hi"))
      ) as? [String: Any]
    )
    XCTAssertNil(plain["dispatchMode"], "A staged steer must not carry the field at all")
    XCTAssertEqual(plain["sessionId"] as? String, "chat-1")

    let atomic = try XCTUnwrap(
      try JSONSerialization.jsonObject(
        with: encoder.encode(
          AgentChatSteerRequest(sessionId: "chat-1", text: "hi", dispatchMode: "interrupt")
        )
      ) as? [String: Any]
    )
    XCTAssertEqual(atomic["dispatchMode"] as? String, "interrupt")
  }

  func testWorkChatStopCapabilityMirrorsDesktopStopMatrix() {
    XCTAssertEqual(
      WorkChatStopCapability.modes,
      [
        .stopOnly,
        .stopAndClear,
        .stopAndBackground,
        .stopAndClearAndBackground,
        .stopAndClearAndChildren,
        .stopEverythingAndChildren,
      ]
    )
    XCTAssertEqual(WorkChatStopCapability.defaultMode, .stopAndClear)
    XCTAssertEqual(WorkChatStopCapability.copy(mode: .stopOnly, jobCount: 3).title, "Turn only")
    XCTAssertEqual(WorkChatStopCapability.copy(mode: .stopAndClear, jobCount: 3).title, "Turn + queue")
    XCTAssertEqual(
      WorkChatStopCapability.copy(mode: .stopAndBackground, jobCount: 3).title,
      "Turn + background (3 jobs)"
    )
    XCTAssertEqual(
      WorkChatStopCapability.copy(mode: .stopAndClearAndBackground, jobCount: 1).title,
      "Turn + queue + background (1 job)"
    )
    XCTAssertEqual(AgentChatStopMode.stopOnly.rawValue, "stop_only")
    XCTAssertEqual(AgentChatStopMode.stopAndClear.rawValue, "stop_and_clear")
    XCTAssertEqual(AgentChatStopMode.stopAndBackground.rawValue, "stop_and_background")
    XCTAssertEqual(AgentChatStopMode.stopAndClearAndBackground.rawValue, "stop_and_clear_and_background")
  }

  func testAgentChatSessionSummaryDecodesUsageLimitParkFields() throws {
    let data = Data(#"""
    {
      "sessionId":"chat-1",
      "laneId":"lane-1",
      "provider":"claude",
      "model":"claude-sonnet",
      "status":"idle",
      "startedAt":"2026-07-08T00:00:00.000Z",
      "lastActivityAt":"2026-07-08T00:00:03.000Z",
      "autoContinueAtUsageLimit":false,
      "usageLimitParkedUntil":"2026-07-08T00:47:00.000Z",
      "activeBackgroundTaskCount":3
    }
    """#.utf8)
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: data)
    XCTAssertEqual(summary.autoContinueAtUsageLimit, false)
    XCTAssertEqual(summary.usageLimitParkedUntil, "2026-07-08T00:47:00.000Z")
    XCTAssertEqual(summary.activeBackgroundTaskCount, 3)
  }

  func testAgentChatSessionSummaryDecodesCursorRuntimeOverLeftoverCloudAgentId() throws {
    let data = Data(#"""
    {
      "sessionId":"chat-1",
      "laneId":"lane-1",
      "provider":"cursor",
      "model":"composer-2",
      "status":"idle",
      "startedAt":"2026-09-17T00:00:00.000Z",
      "lastActivityAt":"2026-09-17T00:00:03.000Z",
      "cursorCloudAgentId":"cloud-agent-1",
      "cursorRuntime":"local"
    }
    """#.utf8)
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: data)
    XCTAssertEqual(summary.cursorCloudAgentId, "cloud-agent-1")
    XCTAssertEqual(summary.cursorRuntime, "local")
    XCTAssertFalse(workChatCursorSessionRunsInCloud(
      provider: summary.provider,
      cursorRuntime: summary.cursorRuntime,
      cursorCloudAgentId: summary.cursorCloudAgentId
    ))
  }

  func testAgentChatContextUsageCategoryDecodesKindNotName() throws {
    let data = Data(#"""
    {"name":"Free","tokens":1200,"percentage":12,"kind":"used"}
    """#.utf8)
    let category = try JSONDecoder().decode(AgentChatContextUsageCategory.self, from: data)
    XCTAssertEqual(category.name, "Free")
    XCTAssertEqual(category.kind, "used")
  }

  func testAgentChatScheduledWorkItemDecodesAutoResumeSource() throws {
    let data = Data(#"""
    {
      "id":"auto-resume:chat-1",
      "sessionId":"chat-1",
      "kind":"wakeup",
      "status":"scheduled",
      "title":"Auto-resume",
      "prompt":"continue",
      "createdAt":"2026-07-08T00:00:00.000Z",
      "durable":true,
      "cancellable":true,
      "source":"auto_resume_limit",
      "nextRunAt":"2026-07-08T00:47:00.000Z"
    }
    """#.utf8)
    let item = try JSONDecoder().decode(AgentChatScheduledWorkItem.self, from: data)
    XCTAssertEqual(item.source, "auto_resume_limit")
    XCTAssertTrue(WorkUsageLimitOptOut.isPendingAutoResume(item))
    XCTAssertTrue(
      WorkUsageLimitOptOut.shouldShow(
        autoContinueAtUsageLimit: nil,
        usageLimitParkedUntil: nil,
        scheduledWork: [item],
        now: Date(timeIntervalSince1970: 1_783_468_800)
      )
    )
  }

  func testWorkSubagentCanStopTaskSkipsSpawnedChatsAndSettledRows() {
    func snap(taskId: String, status: WorkSubagentSnapshot.Status, agentType: String? = "code-reviewer") -> WorkSubagentSnapshot {
      WorkSubagentSnapshot(
        taskId: taskId,
        agentId: taskId,
        agentType: agentType,
        parentToolUseId: nil,
        description: "Audit chat renderer",
        background: false,
        label: nil,
        model: nil,
        reasoningEffort: nil,
        status: status,
        lastToolName: nil,
        latestSummary: nil,
        turnId: nil,
        startedAt: nil,
        updatedAt: nil
      )
    }
    let running = snap(taskId: "agent-1", status: .running)
    XCTAssertTrue(workSubagentCanStopTask(running))
    XCTAssertEqual(workSubagentStopLabel(running), "Stop code-reviewer")
    XCTAssertFalse(workSubagentCanStopTask(snap(taskId: "agent-1", status: .succeeded)))
    XCTAssertFalse(workSubagentCanStopTask(snap(taskId: "chat:child-1", status: .running)))
  }

  func testSyncChatMessageDeliveryParsesQueuedSteerResult() {
    XCTAssertEqual(syncChatMessageDelivery(from: ["ok": true, "steerId": "steer-1", "queued": true]), .queued(steerId: "steer-1"))
    XCTAssertEqual(syncChatMessageDelivery(from: ["ok": true, "steerId": "steer-1", "queued": false]), .sent)
    XCTAssertEqual(
      syncChatMessageDelivery(from: ["ok": true, "steerId": "steer-1", "queued": false, "reason": "queue_full"]),
      .dropped(reason: "queue_full")
    )
    XCTAssertEqual(syncChatMessageDelivery(from: NSNull()), .sent)
  }

  /// Regression: a partial Work-list refresh must MERGE into the summary cache,
  /// never replace it. The composer's model/permission controls gate on the open
  /// session's cached summary (`isAvailable`), so if a reduced refresh that omits
  /// the open session evicted it, those controls would blank mid-session. This
  /// pins that `cacheChatSummaries` keeps the omitted session's summary — with
  /// its mode fields intact — while still overwriting the entries that ARE
  /// present. The explicit whole-cache reset path stays covered by disconnect.
  @MainActor
  func testCacheChatSummariesMergesAndKeepsOpenSessionOnPartialRefresh() {
    let database = makeDatabase(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)

    let openSession = makeAgentChatSessionSummary(
      sessionId: "open-session",
      status: "active",
      permissionMode: "acceptEdits"
    )
    let otherSession = makeAgentChatSessionSummary(sessionId: "other-session", status: "idle")
    service.cacheChatSummaries([
      openSession.sessionId: openSession,
      otherSession.sessionId: otherSession,
    ])

    // Partial refresh: only "other-session" (now active), omitting the currently
    // open session entirely — the shape a reduced-sync-load prefix or an empty
    // `listChatSessions` result hands off.
    let otherRefreshed = makeAgentChatSessionSummary(sessionId: "other-session", status: "active")
    service.cacheChatSummaries([otherRefreshed.sessionId: otherRefreshed])

    XCTAssertEqual(
      service.chatSummaryCache["open-session"],
      openSession,
      "Partial refresh must not evict the open session's summary; its composer controls gate on it."
    )
    XCTAssertEqual(
      service.chatSummaryCache["open-session"]?.permissionMode,
      "acceptEdits",
      "The open session's mode fields must survive a partial refresh."
    )
    XCTAssertEqual(
      service.chatSummaryCache["other-session"]?.status,
      "active",
      "Entries present in the refresh must be overwritten with the newer summary."
    )
  }

  func testDatabaseFileSnapshotsAreScopedByWorkspaceForSamePath() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)
    let sharedPath = "Sources/App.swift"

    try database.replaceFilesWorkspaces([
      FilesWorkspace(
        id: "workspace-a",
        kind: "worktree",
        laneId: "lane-a",
        name: "A",
        rootPath: "/repo/.ade/worktrees/a",
        isReadOnlyByDefault: false
      ),
      FilesWorkspace(
        id: "workspace-b",
        kind: "worktree",
        laneId: "lane-b",
        name: "B",
        rootPath: "/repo/.ade/worktrees/b",
        isReadOnlyByDefault: false
      ),
    ])

    try database.cacheFileContentSnapshot(
      workspaceId: "workspace-a",
      path: sharedPath,
      blob: SyncFileBlob(
        path: sharedPath,
        size: 1,
        mimeType: nil,
        encoding: "utf-8",
        isBinary: false,
        content: "a",
        languageId: "swift"
      )
    )
    try database.cacheFileContentSnapshot(
      workspaceId: "workspace-b",
      path: sharedPath,
      blob: SyncFileBlob(
        path: sharedPath,
        size: 1,
        mimeType: nil,
        encoding: "utf-8",
        isBinary: false,
        content: "b",
        languageId: "swift"
      )
    )
    try database.cacheFileDiffSnapshot(
      workspaceId: "workspace-a",
      path: sharedPath,
      mode: "unstaged",
      diff: FileDiff(
        path: sharedPath,
        mode: "unstaged",
        original: DiffSide(exists: true, text: "old-a"),
        modified: DiffSide(exists: true, text: "new-a"),
        isBinary: false,
        language: "swift"
      )
    )
    try database.cacheFileDiffSnapshot(
      workspaceId: "workspace-b",
      path: sharedPath,
      mode: "unstaged",
      diff: FileDiff(
        path: sharedPath,
        mode: "unstaged",
        original: DiffSide(exists: true, text: "old-b"),
        modified: DiffSide(exists: true, text: "new-b"),
        isBinary: false,
        language: "swift"
      )
    )
    try database.cacheFileHistorySnapshot(
      workspaceId: "workspace-a",
      path: sharedPath,
      entries: [
        GitFileHistoryEntry(
          commitSha: "aaa",
          shortSha: "aaa",
          authorName: "A",
          authoredAt: "2026-04-11T21:00:00.000Z",
          subject: "Change A",
          path: sharedPath,
          previousPath: nil,
          changeType: "modified"
        )
      ]
    )
    try database.cacheFileHistorySnapshot(
      workspaceId: "workspace-b",
      path: sharedPath,
      entries: [
        GitFileHistoryEntry(
          commitSha: "bbb",
          shortSha: "bbb",
          authorName: "B",
          authoredAt: "2026-04-12T21:00:00.000Z",
          subject: "Change B",
          path: sharedPath,
          previousPath: nil,
          changeType: "modified"
        )
      ]
    )

    XCTAssertEqual(database.fetchFileContentSnapshot(workspaceId: "workspace-a", path: sharedPath)?.content, "a")
    XCTAssertEqual(database.fetchFileContentSnapshot(workspaceId: "workspace-b", path: sharedPath)?.content, "b")
    XCTAssertEqual(
      database.fetchFileDiffSnapshot(workspaceId: "workspace-a", path: sharedPath, mode: "unstaged")?.modified.text,
      "new-a"
    )
    XCTAssertEqual(
      database.fetchFileDiffSnapshot(workspaceId: "workspace-b", path: sharedPath, mode: "unstaged")?.modified.text,
      "new-b"
    )
    XCTAssertEqual(database.fetchFileHistorySnapshot(workspaceId: "workspace-a", path: sharedPath)?.first?.subject, "Change A")
    XCTAssertEqual(database.fetchFileHistorySnapshot(workspaceId: "workspace-b", path: sharedPath)?.first?.subject, "Change B")
    database.close()
  }

  func testAgentChatTranscriptResponseDecodesEntries() throws {
    let payload: [String: Any] = [
      "sessionId": "chat-1",
      "entries": [
        [
          "role": "user",
          "text": "Ship Work tab parity.",
          "timestamp": "2026-03-25T00:00:00.000Z",
        ],
        [
          "role": "assistant",
          "text": "On it.",
          "timestamp": "2026-03-25T00:00:01.000Z",
          "turnId": "turn-1",
        ],
      ],
      "truncated": false,
      "totalEntries": 2,
    ]

    let data = try JSONSerialization.data(withJSONObject: payload)
    let decoded = try JSONDecoder().decode(AgentChatTranscriptResponse.self, from: data)

    XCTAssertEqual(decoded.sessionId, "chat-1")
    XCTAssertEqual(decoded.entries.count, 2)
    XCTAssertEqual(decoded.entries.last?.turnId, "turn-1")
    XCTAssertFalse(decoded.truncated)
    XCTAssertEqual(decoded.totalEntries, 2)
  }

  /// Durable-wakeup parity (desktop 93d7f889): the host now emits `paused`,
  /// `fired`, and `late` on scheduled_work_update. iOS carries `status` as a raw
  /// String, so new/unknown statuses must decode without crashing. Host
  /// `firedAt` / `late` fields are retained for the Earlier history row.
  func testParseWorkChatTranscriptToleratesPausedAndUnknownScheduleStatuses() {
    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:01.000Z","sequence":1,"event":{"type":"scheduled_work_update","id":"cron-1","kind":"cron","status":"paused","origin":"schedule_cron","title":"Nightly checks","cron":"0 9 * * *","turnId":"turn-1"}}
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:02.000Z","sequence":2,"event":{"type":"scheduled_work_update","id":"wakeup-2","kind":"wakeup","status":"fired","origin":"schedule_wakeup","title":"Fired wakeup","firedAt":"2026-07-08T00:00:02.000Z","late":true,"turnId":"turn-2"}}
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:03.000Z","sequence":3,"event":{"type":"scheduled_work_update","id":"future-1","kind":"cron","status":"totally_new_status","origin":"schedule_cron","title":"Future status","turnId":"turn-3"}}
    """

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: parseWorkChatTranscript(raw),
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )

    let byId = Dictionary(
      uniqueKeysWithValues: snapshot.scheduledWorkSnapshots.map { ($0.id, $0) }
    )
    XCTAssertEqual(byId["cron-1"]?.status, "paused")
    XCTAssertEqual(byId["wakeup-2"]?.status, "fired")
    XCTAssertEqual(byId["wakeup-2"]?.firedAt, "2026-07-08T00:00:02.000Z")
    XCTAssertEqual(byId["wakeup-2"]?.late, true)
    XCTAssertEqual(byId["future-1"]?.status, "totally_new_status")

    // Paused schedules stay in the active partition but read dormant in UI.
    XCTAssertTrue(workScheduledWorkIsPaused("paused"))
    XCTAssertFalse(workScheduledWorkIsPaused("scheduled"))
    if let paused = byId["cron-1"] {
      XCTAssertTrue(workScheduledWorkIsActive(paused))
    } else {
      XCTFail("Expected paused snapshot")
    }
    // Fired one-shot wakeups move to Earlier, while recurring fires stay active.
    if let fired = byId["wakeup-2"] {
      XCTAssertTrue(workScheduleItemIsFiredOneShotWakeup(fired))
      XCTAssertTrue(workScheduleItemIsEarlier(fired))
      XCTAssertFalse(workScheduledWorkIsActive(fired))
    } else {
      XCTFail("Expected fired snapshot")
    }

    // All three are cron/wakeup schedule kinds, so they belong in the Schedule
    // section (not Background) of the Chat Info sheet.
    let scheduleItems = workChatInfoScheduleItems(snapshot.scheduledWorkSnapshots)
    XCTAssertEqual(Set(scheduleItems.map(\.id)), ["cron-1", "wakeup-2", "future-1"])
  }

  func testScheduledWorkSummaryRecoversFromEmptyManagedStateAndProvidesAuthoritativeRows() throws {
    let summaryData = Data(#"""
    {
      "sessionId":"chat-1",
      "laneId":"lane-1",
      "provider":"claude",
      "model":"claude-sonnet",
      "status":"idle",
      "startedAt":"2026-07-08T00:00:00.000Z",
      "lastActivityAt":"2026-07-08T00:00:03.000Z",
      "scheduledWorkPaused":true,
      "nextWakeAt":"2026-07-08T00:20:00.000Z",
      "scheduledWork":[{
        "id":"managed-1",
        "sessionId":"chat-1",
        "kind":"cron",
        "status":"paused",
        "title":"Managed CI watcher",
        "prompt":"Check CI",
        "createdAt":"2026-07-08T00:00:03.000Z",
        "durable":true,
        "cancellable":true
      }]
    }
    """#.utf8)
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: summaryData)
    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:01.000Z","sequence":1,"event":{"type":"scheduled_work_update","id":"stale-1","kind":"cron","status":"scheduled","durable":true,"title":"Stale watcher"}}
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:02.000Z","sequence":2,"event":{"type":"scheduled_work_update","id":"managed-1","kind":"cron","status":"scheduled","durable":true,"title":"Old managed title"}}
    {"sessionId":"chat-1","timestamp":"2026-07-08T00:00:03.000Z","sequence":3,"event":{"type":"scheduled_work_update","id":"provider-only","kind":"cron","status":"scheduled","durable":false,"title":"Provider-only watcher"}}
    """

    let local = buildWorkScheduledWorkSnapshots(from: parseWorkChatTranscript(raw))
    let recovered = mergeManagedWorkScheduledWorkSnapshots(
      local: local,
      managedWork: []
    )
    let recoveredById = Dictionary(uniqueKeysWithValues: recovered.map { ($0.id, $0) })

    XCTAssertEqual(recoveredById["stale-1"]?.durable, true)
    XCTAssertEqual(recoveredById["provider-only"]?.durable, false)

    let merged = mergeManagedWorkScheduledWorkSnapshots(
      local: local,
      managedWork: summary.scheduledWork
    )
    let byId = Dictionary(uniqueKeysWithValues: merged.map { ($0.id, $0) })

    XCTAssertEqual(summary.scheduledWork?.count, 1)
    XCTAssertEqual(summary.scheduledWorkPaused, true)
    XCTAssertEqual(summary.nextWakeAt, "2026-07-08T00:20:00.000Z")
    XCTAssertNil(byId["stale-1"])
    XCTAssertEqual(byId["managed-1"]?.status, "paused")
    XCTAssertEqual(byId["managed-1"]?.title, "Managed CI watcher")
    XCTAssertEqual(byId["managed-1"]?.cancellable, true)
    XCTAssertEqual(byId["provider-only"]?.durable, false)
    XCTAssertNil(byId["provider-only"]?.cancellable)
  }

  func testScheduledWorkSummaryFieldsRemainOptionalForOlderHosts() throws {
    let legacyData = Data(#"""
    {
      "sessionId":"chat-legacy",
      "laneId":"lane-1",
      "provider":"claude",
      "model":"claude-sonnet",
      "status":"idle",
      "startedAt":"2026-07-08T00:00:00.000Z",
      "lastActivityAt":"2026-07-08T00:00:03.000Z"
    }
    """#.utf8)

    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: legacyData)
    XCTAssertNil(summary.scheduledWorkPaused)
    XCTAssertNil(summary.nextWakeAt)
  }

  /// The other direction of the same contract: a host newer than this build.
  ///
  /// Desktop tags rows ADE armed itself (`source: "auto_resume_limit"`, the
  /// auto-resume-after-usage-limit row) and iOS deliberately ships no UI for
  /// that tag. The exclusion only holds if the tag is inert AND the row still
  /// reaches the generic Chat info schedule list self-describing — its title
  /// carries the host's reason, and `cancellable` keeps the Cancel affordance
  /// that routes back through `chat.cancelScheduledWork`, which is where the
  /// host clears its own re-arm state. A `CodingKeys` block or a stricter
  /// decoder added later would drop the whole row, not just the tag.
  func testScheduledWorkRowFromNewerHostDecodesAndRendersWithoutTagAwareness() throws {
    let summaryData = Data(#"""
    {
      "sessionId":"chat-auto-resume",
      "laneId":"lane-1",
      "provider":"claude",
      "model":"claude-sonnet",
      "status":"idle",
      "startedAt":"2026-07-08T00:00:00.000Z",
      "lastActivityAt":"2026-07-08T00:00:03.000Z",
      "scheduledWork":[{
        "id":"auto-resume:chat-auto-resume",
        "sessionId":"chat-auto-resume",
        "kind":"wakeup",
        "status":"scheduled",
        "title":"Auto-resume after usage limit reset",
        "prompt":"The provider usage limit has reset. Continue the interrupted task from where it stopped; do not restart work that already completed.",
        "reason":"Auto-resume after usage limit reset",
        "nextRunAt":"2026-07-08T01:00:00.000Z",
        "createdAt":"2026-07-08T00:00:03.000Z",
        "durable":true,
        "cancellable":true,
        "source":"auto_resume_limit"
      }]
    }
    """#.utf8)

    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: summaryData)
    XCTAssertEqual(summary.scheduledWork?.count, 1)

    let merged = mergeManagedWorkScheduledWorkSnapshots(
      local: [],
      managedWork: summary.scheduledWork
    )
    let row = try XCTUnwrap(merged.first)
    XCTAssertEqual(row.id, "auto-resume:chat-auto-resume")
    XCTAssertEqual(row.title, "Auto-resume after usage limit reset")
    XCTAssertEqual(row.origin, "schedule_wakeup")
    XCTAssertEqual(row.nextRunAt, "2026-07-08T01:00:00.000Z")
    XCTAssertEqual(row.cancellable, true)
    XCTAssertEqual(row.durable, true)
    // Lands in the schedule section, not background, and is not filed as an
    // already-finished item — so it shows as live work the user can cancel.
    XCTAssertEqual(workChatInfoScheduleItems(merged).map(\.id), [row.id])
    XCTAssertTrue(workChatInfoBackgroundItems(merged).isEmpty)
    XCTAssertFalse(workScheduleItemIsEarlier(row))
  }

  func testParseWorkChatTranscriptAppliesTranscriptRetractionsByMessageId() {
    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-07T00:00:01.000Z","sequence":1,"event":{"type":"text","text":"Superseded answer","messageId":"provider-message-1","turnId":"turn-1"}}
    {"sessionId":"chat-1","timestamp":"2026-07-07T00:00:02.000Z","sequence":2,"event":{"type":"transcript_retraction","messageIds":["provider-message-1"],"reason":"assistant_supersedes","replacementMessageId":"provider-message-2","turnId":"turn-1"}}
    {"sessionId":"chat-1","timestamp":"2026-07-07T00:00:03.000Z","sequence":3,"event":{"type":"text","text":"Replacement answer","messageId":"provider-message-2","turnId":"turn-1"}}
    """

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: parseWorkChatTranscript(raw),
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )
    let messages = snapshot.timeline.compactMap { entry -> WorkChatMessage? in
      if case .message(let message) = entry.payload { return message }
      return nil
    }

    XCTAssertEqual(messages.map(\.markdown), ["Replacement answer"])
    XCTAssertEqual(messages.first?.itemId, "provider-message-2")
  }

  // MARK: - Live title fold (session_meta_updated)

  /// A model change made somewhere else. The notice updates the cached summary
  /// and leaves a stamped change for the open chat. `null` clears a field, an
  /// absent field keeps it, and a notice with no model (a mode change, or an
  /// older computer) is no model change.
  @MainActor
  func testSessionMetaUpdatedModelChangeFoldsNullAndAbsentFields() throws {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    let sessionId = "chat-model-1"
    let summaryPayload: [String: Any] = [
      "sessionId": sessionId,
      "laneId": "lane-1",
      "provider": "claude",
      "model": "sonnet",
      "modelId": "anthropic/claude-sonnet-5",
      "reasoningEffort": "high",
      "title": "Chat",
      "status": "running",
      "startedAt": "2026-07-08T00:00:00.000Z",
      "lastActivityAt": "2026-07-08T00:00:00.000Z",
    ]
    service.cacheChatSummary(try JSONDecoder().decode(
      AgentChatSessionSummary.self,
      from: try JSONSerialization.data(withJSONObject: summaryPayload)
    ))
    func apply(_ event: [String: Any]) throws {
      let payload: [String: Any] = [
        "sessionId": sessionId,
        "timestamp": "2026-07-08T00:00:05.000Z",
        "event": event.merging(["type": "session_meta_updated"]) { current, _ in current },
      ]
      let envelope = try JSONDecoder().decode(
        AgentChatEventEnvelope.self,
        from: try JSONSerialization.data(withJSONObject: payload)
      )
      service.applyChatSessionMetaModeUpdateIfNeeded(envelope: envelope, rawPayload: payload)
    }

    try apply(["permissionMode": "edit"])
    XCTAssertNil(service.chatLiveModelChanges[sessionId])
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.modelId, "anthropic/claude-sonnet-5")

    try apply(["provider": "opencode", "model": "gpt-5.5", "modelId": "opencode/openai/gpt-5.5"])
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.provider, "opencode")
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.model, "gpt-5.5")
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.modelId, "opencode/openai/gpt-5.5")
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.reasoningEffort, "high")
    XCTAssertEqual(service.chatLiveModelChanges[sessionId]?.stamp, 1)

    try apply(["provider": "opencode", "model": "big-pickle", "modelId": NSNull(), "reasoningEffort": NSNull()])
    XCTAssertEqual(service.chatSummaryCache[sessionId]?.model, "big-pickle")
    XCTAssertNil(service.chatSummaryCache[sessionId]?.modelId)
    XCTAssertNil(service.chatSummaryCache[sessionId]?.reasoningEffort)
    XCTAssertEqual(service.chatLiveModelChanges[sessionId]?.stamp, 2)
  }

  func testWorkSubagentSnapshotsDecodeCanonicalDottedLifecycleEvents() throws {
    let json = """
    {
      "sessionId": "chat-1",
      "events": [
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-07T00:00:00.000Z",
          "sequence": 1,
          "event": {
            "type": "subagent.started",
            "agentId": "agent-1",
            "agentType": "Kuhn",
            "parentToolUseId": "call_spawn_agent",
            "description": "Inspect provider parity",
            "model": "opus",
            "turnId": "turn-1"
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-07T00:00:01.000Z",
          "sequence": 2,
          "event": {
            "type": "subagent.progress",
            "agentId": "agent-1",
            "agentType": "Kuhn",
            "parentToolUseId": "call_spawn_agent",
            "text": "Reading runtime events",
            "tokens": 42,
            "lastToolName": "functions.Read",
            "turnId": "turn-1"
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-07T00:00:02.000Z",
          "sequence": 3,
          "event": {
            "type": "subagent.completed",
            "agentId": "agent-1",
            "agentType": "Kuhn",
            "parentToolUseId": "call_spawn_agent",
            "status": "completed",
            "usage": { "totalTokens": 99, "toolUses": 3, "durationMs": 2000 },
            "turnId": "turn-1"
          }
        },
        {
          "sessionId": "chat-1",
          "timestamp": "2026-07-07T00:00:03.000Z",
          "sequence": 4,
          "event": {
            "type": "subagent.progress",
            "agentId": "agent-2",
            "agentType": "Curie",
            "parentToolUseId": "call_spawn_agent_2",
            "lastToolName": "functions.Grep",
            "turnId": "turn-1"
          }
        }
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))
    let transcript = makeWorkChatTranscript(from: snapshot.events)
    let subagents = buildWorkSubagentSnapshots(from: transcript)

    XCTAssertEqual(subagents.count, 2)
    let completed = subagents.first { $0.taskId == "agent-1" }
    XCTAssertEqual(completed?.agentType, "Kuhn")
    XCTAssertEqual(completed?.model, "opus")
    XCTAssertEqual(completed?.parentToolUseId, "call_spawn_agent")
    XCTAssertEqual(completed?.status, WorkSubagentSnapshot.Status.succeeded)
    // The result event carries no real summary (only the injected "Completed"
    // default), so the richer in-flight progress text is preserved — matching
    // the desktop roster's `preferSubagentSummary`, which keeps the longer real
    // summary rather than letting a short default displace it.
    XCTAssertEqual(completed?.latestSummary, "Reading runtime events")
    XCTAssertEqual(completed?.lastToolName, "functions.Read")

    let progressOnly = subagents.first { $0.taskId == "agent-2" }
    XCTAssertEqual(progressOnly?.agentType, "Curie")
    XCTAssertEqual(progressOnly?.parentToolUseId, "call_spawn_agent_2")
    XCTAssertEqual(progressOnly?.status, WorkSubagentSnapshot.Status.running)
    XCTAssertEqual(progressOnly?.latestSummary, "functions.Grep")
    XCTAssertEqual(progressOnly?.lastToolName, "functions.Grep")
  }

  // MARK: - Chat event history: authoritative hasOlderHistory

  func testChatEventHistorySnapshotDecodesHasOlderHistoryAndDefaultsToNilOnLegacyHosts() throws {
    let modern = """
    {
      "sessionId": "chat-1",
      "events": [],
      "truncated": false,
      "hasOlderHistory": false,
      "sessionFound": true,
      "tailStartOffset": 4096
    }
    """
    let decodedModern = try JSONDecoder().decode(
      AgentChatEventHistorySnapshot.self,
      from: Data(modern.utf8)
    )
    XCTAssertEqual(decodedModern.hasOlderHistory, false)
    XCTAssertEqual(decodedModern.tailStartOffset, 4096)

    // A host that predates the field must still decode; `nil` is "unknown",
    // never "no older history".
    let legacy = """
    {
      "sessionId": "chat-1",
      "events": [],
      "truncated": true,
      "sessionFound": true,
      "tailStartOffset": 4096
    }
    """
    let decodedLegacy = try JSONDecoder().decode(
      AgentChatEventHistorySnapshot.self,
      from: Data(legacy.utf8)
    )
    XCTAssertNil(decodedLegacy.hasOlderHistory)
    XCTAssertEqual(decodedLegacy.tailStartOffset, 4096)
  }

  func testMobileHistoryPayloadsDecodeCursorAndUnavailableState() throws {
    let json = """
    {
      "sessionId": "chat-1",
      "events": [],
      "startOffset": 4096,
      "hasMore": true,
      "sessionFound": false,
      "unavailable": true
    }
    """
    let page = try JSONDecoder().decode(
      AgentChatEventHistoryPage.self,
      from: Data(json.utf8)
    )
    XCTAssertEqual(page.startOffset, 4096)
    XCTAssertEqual(page.hasMore, true)
    XCTAssertEqual(page.sessionFound, false)
    XCTAssertEqual(page.unavailable, true)

    let snapshotJSON = """
    {
      "sessionId": "chat-1",
      "capturedAt": "2026-07-28T10:00:00.000Z",
      "truncated": true,
      "tailStartOffset": 2048,
      "hasOlderHistory": true,
      "cursorKind": "byte",
      "events": []
    }
    """
    let snapshot = try JSONDecoder().decode(
      SyncChatSubscribeSnapshotPayload.self,
      from: Data(snapshotJSON.utf8)
    )
    XCTAssertEqual(snapshot.tailStartOffset, 2048)
    XCTAssertEqual(snapshot.hasOlderHistory, true)
    XCTAssertEqual(snapshot.cursorKind, "byte")
  }

  func testChatSubscribeCursorPreservesLegacyUnknownAndOnlyExhaustsExplicitly() {
    XCTAssertNil(syncChatSubscribeHistoryCursor(
      hasOlderHistory: nil,
      tailStartOffset: nil
    ))
    XCTAssertNil(syncChatSubscribeHistoryCursor(
      hasOlderHistory: true,
      tailStartOffset: nil
    ))
    XCTAssertEqual(syncChatSubscribeHistoryCursor(
      hasOlderHistory: nil,
      tailStartOffset: 4_096
    ), 4_096)
    XCTAssertNil(syncChatSubscribeHistoryCursor(
      hasOlderHistory: true,
      tailStartOffset: 4_096,
      cursorKind: "row"
    ))
    XCTAssertEqual(syncChatSubscribeHistoryCursor(
      hasOlderHistory: false,
      tailStartOffset: 4_096,
      cursorKind: "row"
    ), 0)
  }

  // MARK: - Work chat transcript anchor restore

  func testAgentChatSessionSummaryDecodesCursorAndControlFields() throws {
    let payload: [String: Any] = [
      "sessionId": "chat-1",
      "laneId": "lane-1",
      "provider": "cursor",
      "model": "cursor-agent",
      "modelId": "cursor-agent-1",
      "sessionProfile": "profile-1",
      "title": "Cursor chat",
      "goal": "Land Work tab parity",
      "reasoningEffort": "medium",
      "executionMode": "agent",
      "permissionMode": "edit",
      "interactionMode": "chat",
      "claudePermissionMode": "acceptEdits",
      "codexApprovalPolicy": "on-request",
      "codexSandbox": "workspace-write",
      "codexConfigSource": "host",
      "opencodePermissionMode": "edit",
      "droidPermissionMode": "auto-low",
      "cursorModeSnapshot": [
        "currentModeId": "ask",
        "availableModeIds": ["agent", "ask", "manual"],
      ],
      "cursorModeId": "ask",
      "cursorConfigValues": [
        "voice": true,
        "temperature": 0.5,
        "notes": "mobile",
      ],
      "identityKey": "identity-1",
      "surface": "work",
      "automationId": "automation-1",
      "automationRunId": "run-1",
      "capabilityMode": "full",
      "computerUse": [
        "enabled": true,
      ],
      "completion": [
        "timestamp": "2026-03-25T00:00:02.000Z",
        "summary": "Done",
        "status": "completed",
        "artifacts": [
          [
            "type": "file",
            "description": "Updated transcript",
            "reference": "docs/transcript.md",
          ],
        ],
        "blockerDescription": "None",
      ],
      "status": "running",
      "idleSinceAt": "2026-03-25T00:00:01.000Z",
      "startedAt": "2026-03-25T00:00:00.000Z",
      "endedAt": NSNull(),
      "lastActivityAt": "2026-03-25T00:00:02.000Z",
      "lastOutputPreview": "Working...",
      "summary": "Primary chat session",
      "awaitingInput": true,
      "pendingInputItemId": "pending-item-1",
      "steeringInput": true,
      "threadId": "thread-1",
      "requestedCwd": "apps/ios/ADE",
    ]

    let data = try JSONSerialization.data(withJSONObject: payload)
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: data)

    XCTAssertEqual(summary.sessionId, "chat-1")
    XCTAssertEqual(summary.provider, "cursor")
    XCTAssertEqual(summary.droidPermissionMode, "auto-low")
    XCTAssertEqual(summary.cursorModeId, "ask")
    XCTAssertEqual(summary.cursorModeSnapshot, .object([
      "currentModeId": .string("ask"),
      "availableModeIds": .array([.string("agent"), .string("ask"), .string("manual")]),
    ]))
    XCTAssertEqual(summary.cursorConfigValues?["voice"], .bool(true))
    XCTAssertEqual(summary.cursorConfigValues?["temperature"], .number(0.5))
    XCTAssertEqual(summary.completion?.artifacts?.first?.reference, "docs/transcript.md")
    XCTAssertTrue(summary.awaitingInput ?? false)
    XCTAssertEqual(summary.pendingInputItemId, "pending-item-1")
    XCTAssertEqual(summary.steeringInput, true)
    XCTAssertEqual(summary.requestedCwd, "apps/ios/ADE")
  }

  func testPlanningSummaryAndLiveModeUpdatesDecodeCodexAndACPSignals() throws {
    func decodeSummary(_ provider: String, extra: [String: Any]) throws -> AgentChatSessionSummary {
      let payload: [String: Any] = [
        "sessionId": "chat-planning",
        "laneId": "lane-1",
        "provider": provider,
        "model": "test-model",
        "status": "running",
        "startedAt": "2026-03-25T00:00:00.000Z",
        "lastActivityAt": "2026-03-25T00:00:01.000Z",
      ].merging(extra) { _, new in new }
      return try JSONDecoder().decode(
        AgentChatSessionSummary.self,
        from: JSONSerialization.data(withJSONObject: payload)
      )
    }

    var codex = try decodeSummary("codex", extra: [
      "interactionMode": "plan",
      "codexEffectiveCollaborationMode": "default",
    ])
    XCTAssertFalse(workSessionIsPlanning(summary: codex), "requested Plan is not evidence of accepted Codex Plan")

    codex.codexEffectiveCollaborationMode = "plan"
    XCTAssertTrue(workSessionIsPlanning(summary: codex))
    let acceptedDefault = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "codexEffectiveCollaborationMode": "default",
      ])
    )
    XCTAssertTrue(acceptedDefault.hasAnyField)
    codex.applyModeUpdate(acceptedDefault)
    XCTAssertFalse(workSessionIsPlanning(summary: codex))
    XCTAssertEqual(codex.codexEffectiveCollaborationMode, "default")

    var liveCodex = try decodeSummary("codex", extra: ["codexEffectiveCollaborationMode": "plan"])
    var clearedCodex = liveCodex
    let clearCodex = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "codexEffectiveCollaborationMode": NSNull(),
      ])
    )
    XCTAssertTrue(clearCodex.codexEffectiveCollaborationModeWasCleared)
    XCTAssertTrue(clearCodex.hasAnyField)
    clearedCodex.applyModeUpdate(clearCodex)
    liveCodex.mergeModeFields(from: clearedCodex)
    XCTAssertNil(liveCodex.codexEffectiveCollaborationMode)
    XCTAssertFalse(workSessionIsPlanning(summary: liveCodex))

    var cachedPlan = try decodeSummary("codex", extra: ["codexEffectiveCollaborationMode": "plan"])
    let refreshedClear = try decodeSummary("codex", extra: [
      "codexEffectiveCollaborationModeWasCleared": true,
    ])
    cachedPlan.mergeModeFields(from: refreshedClear)
    XCTAssertNil(cachedPlan.codexEffectiveCollaborationMode)
    XCTAssertFalse(workSessionIsPlanning(summary: cachedPlan))

    var cachedPlanFromOlderHost = try decodeSummary(
      "codex",
      extra: ["codexEffectiveCollaborationMode": "plan"]
    )
    let olderHostSummary = try decodeSummary("codex", extra: [:])
    cachedPlanFromOlderHost.mergeModeFields(from: olderHostSummary)
    XCTAssertEqual(cachedPlanFromOlderHost.codexEffectiveCollaborationMode, "plan")
    XCTAssertTrue(workSessionIsPlanning(summary: cachedPlanFromOlderHost))

    var qwen = try decodeSummary("qwen", extra: [
      "acpConfigSnapshot": ["currentModeId": "plan"],
    ])
    XCTAssertEqual(qwen.acpConfigSnapshot, .object(["currentModeId": .string("plan")]))
    XCTAssertTrue(workSessionIsPlanning(summary: qwen))
    let clearACP = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "acpConfigSnapshot": NSNull(),
      ])
    )
    XCTAssertTrue(clearACP.acpConfigSnapshotWasCleared)
    XCTAssertTrue(clearACP.hasAnyField)
    qwen.applyModeUpdate(clearACP)
    XCTAssertNil(qwen.acpConfigSnapshot)
    XCTAssertFalse(workSessionIsPlanning(summary: qwen))
  }

  func testAgentChatSessionSummaryPreservesExplicitCursorModeClear() throws {
    let payload: [String: Any] = [
      "sessionId": "chat-cleared",
      "laneId": "lane-1",
      "provider": "cursor",
      "model": "composer-2",
      "permissionMode": "default",
      "cursorModeSnapshot": [
        "currentModeId": "full-auto",
        "availableModeIds": ["agent", "ask", "plan", "full-auto"],
      ],
      "cursorModeId": NSNull(),
      "cursorModeIdWasCleared": true,
      "status": "idle",
      "startedAt": "2026-03-25T00:00:00.000Z",
      "lastActivityAt": "2026-03-25T00:00:00.000Z",
    ]

    let summary = try JSONDecoder().decode(
      AgentChatSessionSummary.self,
      from: try JSONSerialization.data(withJSONObject: payload)
    )

    XCTAssertTrue(summary.cursorModeIdWasCleared == true)
    XCTAssertEqual(workInitialRuntimeMode(summary), "default")
    XCTAssertEqual(workInitialCursorModeId(summary), "agent")
  }

  func testAgentChatMetaModeUpdateAppliesCursorConfigAndExplicitClear() throws {
    let summaryPayload: [String: Any] = [
      "sessionId": "chat-1",
      "laneId": "lane-1",
      "provider": "cursor",
      "model": "cursor-agent",
      "modelId": "cursor-agent-1",
      "cursorModeId": "ask",
      "cursorConfigValues": ["voice": true],
      "status": "running",
      "startedAt": "2026-03-25T00:00:00.000Z",
      "lastActivityAt": "2026-03-25T00:00:00.000Z",
    ]
    var summary = try JSONDecoder().decode(
      AgentChatSessionSummary.self,
      from: try JSONSerialization.data(withJSONObject: summaryPayload)
    )
    XCTAssertEqual(summary.cursorModeId, "ask")

    // A config-only update carries new cursorConfigValues and, per the host
    // emit, the current (non-null) cursorModeId. Both should be applied.
    let configUpdate = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: try JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "cursorModeId": "ask",
        "cursorConfigValues": ["voice": false, "temperature": 0.7],
      ])
    )
    XCTAssertTrue(configUpdate.hasAnyField)
    summary.applyModeUpdate(configUpdate)
    XCTAssertEqual(summary.cursorModeId, "ask")
    XCTAssertEqual(summary.cursorConfigValues?["voice"], .bool(false))
    XCTAssertEqual(summary.cursorConfigValues?["temperature"], .number(0.7))

    // An explicit `cursorModeId: null` is an intentional clear and must drop
    // the mode rather than being ignored as if the key were absent.
    let clearUpdate = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: try JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "cursorModeId": NSNull(),
      ])
    )
    XCTAssertTrue(clearUpdate.cursorModeIdWasCleared)
    XCTAssertTrue(clearUpdate.hasAnyField)
    summary.applyModeUpdate(clearUpdate)
    XCTAssertNil(summary.cursorModeId)
    XCTAssertTrue(summary.cursorModeIdWasCleared == true)

    // A partial update that omits cursorModeId entirely must NOT clear it.
    summary.cursorModeId = "agent"
    summary.cursorModeIdWasCleared = false
    let unrelatedUpdate = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: try JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "permissionMode": "edit",
      ])
    )
    XCTAssertFalse(unrelatedUpdate.cursorModeIdWasCleared)
    summary.applyModeUpdate(unrelatedUpdate)
    XCTAssertEqual(summary.cursorModeId, "agent")

    // An explicit `cursorConfigValues: null` is likewise an intentional clear —
    // decodeIfPresent alone collapses it into "absent", so the decoder records
    // `cursorConfigValuesWasCleared` and applyModeUpdate drops the stale config.
    summary.cursorConfigValues = ["voice": .bool(true)]
    let configClearUpdate = try JSONDecoder().decode(
      AgentChatSessionMetaModeUpdate.self,
      from: try JSONSerialization.data(withJSONObject: [
        "type": "session_meta_updated",
        "cursorConfigValues": NSNull(),
      ])
    )
    XCTAssertTrue(configClearUpdate.cursorConfigValuesWasCleared)
    XCTAssertTrue(configClearUpdate.hasAnyField)
    summary.applyModeUpdate(configClearUpdate)
    XCTAssertNil(summary.cursorConfigValues)

    // A partial update that omits cursorConfigValues must NOT clear it.
    summary.cursorConfigValues = ["voice": .bool(true)]
    XCTAssertFalse(unrelatedUpdate.cursorConfigValuesWasCleared)
    summary.applyModeUpdate(unrelatedUpdate)
    XCTAssertEqual(summary.cursorConfigValues?["voice"], .bool(true))

    // The cache fold above is only half the story: the open chat view rebuilds
    // its LIVE summary from the cache via `mergeModeFields(from:)`. The cache is
    // authoritative for cursor fields, and the explicit clear marker travels
    // with the nullable mode so Swift does not mistake null for omission.
    var cachedAfterClear = summary
    cachedAfterClear.cursorModeId = nil
    cachedAfterClear.cursorModeIdWasCleared = true
    cachedAfterClear.cursorConfigValues = nil
    var liveSummary = summary
    liveSummary.cursorModeId = "agent"
    liveSummary.cursorConfigValues = ["voice": .bool(true)]
    var mergedCleared = liveSummary
    mergedCleared.mergeModeFields(from: cachedAfterClear)
    XCTAssertNil(mergedCleared.cursorModeId, "explicit cache clear must null the live cursor mode")
    XCTAssertNil(mergedCleared.cursorConfigValues, "explicit cache clear must null the live cursor config")

    // Regression guard (the "stale clear marker wins" bug): after a clear, a
    // host that RESTORES a non-null mode/config must reset the marker, so the
    // restored value survives.
    var cachedRestored = summary
    cachedRestored.cursorModeId = "plan"
    cachedRestored.cursorModeIdWasCleared = false
    cachedRestored.cursorConfigValues = ["voice": .bool(false)]
    var liveAfterClear = liveSummary
    liveAfterClear.cursorModeId = nil
    liveAfterClear.cursorConfigValues = nil
    liveAfterClear.mergeModeFields(from: cachedRestored)
    XCTAssertEqual(liveAfterClear.cursorModeId, "plan", "a host-restored mode must not be re-cleared")
    XCTAssertEqual(
      liveAfterClear.cursorConfigValues?["voice"], .bool(false),
      "a host-restored config must not be re-cleared"
    )
  }

  func testAgentChatSessionDecodesCodexFastModeFlag() throws {
    let payload: [String: Any] = [
      "sessionId": "chat-fast",
      "laneId": "lane-1",
      "provider": "codex",
      "model": "gpt-5.4",
      "reasoningEffort": "high",
      "codexFastMode": true,
      "fastMode": true,
      "status": "active",
      "createdAt": "2026-03-25T00:00:00.000Z",
      "lastActivityAt": "2026-03-25T00:00:01.000Z",
    ]
    let data = try JSONSerialization.data(withJSONObject: payload)
    let session = try JSONDecoder().decode(AgentChatSession.self, from: data)
    XCTAssertEqual(session.codexFastMode, true)
    XCTAssertEqual(session.fastMode, true)
    XCTAssertEqual(session.effectiveFastMode, true)

    let summaryPayload: [String: Any] = [
      "sessionId": "chat-fast",
      "laneId": "lane-1",
      "provider": "codex",
      "model": "gpt-5.4",
      "codexFastMode": false,
      "fastMode": true,
      "status": "active",
      "startedAt": "2026-03-25T00:00:00.000Z",
      "lastActivityAt": "2026-03-25T00:00:01.000Z",
    ]
    let summaryData = try JSONSerialization.data(withJSONObject: summaryPayload)
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: summaryData)
    XCTAssertEqual(summary.codexFastMode, false)
    XCTAssertEqual(summary.fastMode, true)
    XCTAssertEqual(summary.effectiveFastMode, true)

    // Missing key keeps the flag nil so older app servers continue to decode.
    let legacyPayload: [String: Any] = [
      "sessionId": "chat-legacy",
      "laneId": "lane-1",
      "provider": "claude",
      "model": "claude-sonnet-5",
      "status": "active",
      "startedAt": "2026-03-25T00:00:00.000Z",
      "lastActivityAt": "2026-03-25T00:00:01.000Z",
    ]
    let legacyData = try JSONSerialization.data(withJSONObject: legacyPayload)
    let legacy = try JSONDecoder().decode(AgentChatSessionSummary.self, from: legacyData)
    XCTAssertNil(legacy.codexFastMode)
    XCTAssertNil(legacy.fastMode)
    XCTAssertEqual(legacy.effectiveFastMode, false)
  }

  func testCtoMemoryDecodesV2PayloadAndIgnoresV1Keys() throws {
    let payload: [String: Any] = [
      "memory": "- Prefers monochrome UI\n- Ships mac-only releases",
      "memoryBytes": 46,
      "memoryLimitBytes": 4096,
      "userNotes": "- Short answers",
      "userNotesLimitBytes": 2048,
      "memoryHash": "abc",
      "userNotesHash": "def",
      "openWork": [
        ["id": "ow-1", "text": "Land the fix", "createdAt": "2026-11-14T09:00:00Z", "doneAt": NSNull(), "addedBy": "cto"],
        ["id": "ow-2", "text": "Ship it", "createdAt": "2026-11-14T09:00:00Z", "doneAt": "2026-11-14T10:00:00Z", "addedBy": "user"],
      ],
      // An older host's v1 keys still decode as noise.
      "threadState": "",
      "dailyLog": "",
      "projectBrief": NSNull(),
      "updatedAt": "2026-07-04T12:00:00.000Z",
    ]
    let data = try JSONSerialization.data(withJSONObject: payload)
    let memory = try JSONDecoder().decode(CtoMemory.self, from: data)

    XCTAssertEqual(memory.noteLines, ["Prefers monochrome UI", "Ships mac-only releases"])
    XCTAssertEqual(memory.memoryLimitBytes, 4096)
    XCTAssertEqual(memory.userNotesLimitBytes, 2048)
    XCTAssertEqual(memory.memoryHash, "abc")
    XCTAssertEqual(memory.userNotesHash, "def")
    XCTAssertEqual(memory.openWork?.map(\.isDone), [false, true])
    XCTAssertFalse(memory.isEmpty)
  }

  func testCtoMemoryDecodesPartialAndEmptyPayload() throws {
    // A host that only returns `memory` (missing/null other fields) must still
    // decode — every v2 field is optional.
    let partial: [String: Any] = ["memory": "just one fact", "userNotes": NSNull(), "openWork": NSNull()]
    let partialData = try JSONSerialization.data(withJSONObject: partial)
    let partialMemory = try JSONDecoder().decode(CtoMemory.self, from: partialData)
    XCTAssertEqual(partialMemory.memory, "just one fact")
    XCTAssertNil(partialMemory.userNotes)
    XCTAssertNil(partialMemory.openWork)
    XCTAssertNil(partialMemory.memoryHash)
    XCTAssertFalse(partialMemory.isEmpty)

    let emptyData = try JSONSerialization.data(withJSONObject: [String: Any]())
    let emptyMemory = try JSONDecoder().decode(CtoMemory.self, from: emptyData)
    XCTAssertTrue(emptyMemory.isEmpty)
  }

  func testCtoIdentityPatchPreservesHostOnboardingMarkers() throws {
    // The host keeps its own non-user markers in `completedSteps` ("intro" =
    // the CTO's opening turn was already sent, "memory_gardener" = the memory
    // pass ran) and `cto.updateIdentity` replaces `onboardingState` wholesale.
    // The phone has no setup flow of its own any more, so the only thing that
    // keeps those markers alive is a lossless round-trip: whatever the host
    // sent has to come back out of a patch unchanged.
    let identity = try JSONDecoder().decode(
      CtoIdentity.self,
      from: JSONSerialization.data(withJSONObject: [
        "name": "CTO",
        "onboardingState": [
          "completedSteps": ["intro", "memory_gardener"],
          // A host that still sends the retired wizard fields must not break
          // decoding; Swift ignores unknown keys and the markers survive.
          "dismissedAt": NSNull(),
          "completedAt": "2026-07-04T00:00:00Z",
        ],
      ])
    )
    XCTAssertEqual(identity.onboardingState?.completedSteps, ["intro", "memory_gardener"])

    var patch = CtoIdentityPatch()
    patch.name = "Ada"
    patch.onboardingState = identity.onboardingState

    let encoded = try JSONSerialization.jsonObject(
      with: JSONEncoder().encode(patch)
    ) as? [String: Any]
    let state = encoded?["onboardingState"] as? [String: Any]
    XCTAssertEqual(state?["completedSteps"] as? [String], ["intro", "memory_gardener"])
    // The retired wizard fields are NOT resurrected on the way back: the host's
    // `normalizeOnboardingState` keeps `completedSteps` and nothing else, so a
    // phone echoing `completedAt` would be writing a field with no reader.
    XCTAssertNil(state?["completedAt"])
    XCTAssertNil(state?["dismissedAt"])
    // Nothing on the phone injects a step of its own into the host's list.
    XCTAssertFalse((state?["completedSteps"] as? [String] ?? []).contains("identity"))
  }

  func testCtoAttentionDecodesLegacyAndExplicitStatesAndRetainsUnknownProbe() throws {
    // `cto.getAttention` returns `{ status, awaitingInput, since }` and the host sends
    // JSON `null` for `since` whenever nothing is waiting — a non-optional
    // `since` would throw there and the tab badge would silently never light.
    let waitingData = try JSONSerialization.data(withJSONObject: [
      "status": "awaiting-input",
      "awaitingInput": true,
      "since": "2026-07-31T00:00:00Z",
    ])
    let waiting = try JSONDecoder().decode(CtoAttention.self, from: waitingData)
    XCTAssertEqual(waiting.effectiveStatus, .awaitingInput)
    XCTAssertTrue(waiting.isAwaitingInput)
    XCTAssertTrue(waiting.awaitingInput)
    XCTAssertEqual(waiting.since, "2026-07-31T00:00:00Z")

    let idleData = try JSONSerialization.data(withJSONObject: [
      "status": "idle",
      "awaitingInput": false,
      "since": NSNull(),
    ])
    let idle = try JSONDecoder().decode(CtoAttention.self, from: idleData)
    XCTAssertEqual(idle.effectiveStatus, .idle)
    XCTAssertFalse(idle.isAwaitingInput)
    XCTAssertFalse(idle.awaitingInput)
    XCTAssertNil(idle.since)
    XCTAssertEqual(idle, CtoAttention.idle)

    // An older/leaner host may omit the key entirely rather than send null.
    let omittedData = try JSONSerialization.data(withJSONObject: ["awaitingInput": true])
    let omitted = try JSONDecoder().decode(CtoAttention.self, from: omittedData)
    XCTAssertEqual(omitted.effectiveStatus, .awaitingInput)
    XCTAssertTrue(omitted.isAwaitingInput)
    XCTAssertTrue(omitted.awaitingInput)
    XCTAssertNil(omitted.since)

    let unknownData = try JSONSerialization.data(withJSONObject: [
      "status": "unknown",
      "awaitingInput": false,
      "since": NSNull(),
    ])
    let unknown = try JSONDecoder().decode(CtoAttention.self, from: unknownData)
    XCTAssertEqual(unknown.effectiveStatus, .unknown)
    XCTAssertFalse(unknown.isAwaitingInput)

    XCTAssertEqual(waiting.updating(with: unknown), waiting)
    XCTAssertEqual(waiting.updating(with: idle), idle)
    XCTAssertEqual(idle.updating(with: waiting), waiting)
  }

  @MainActor
  func testCtoAttentionResetsWhenActiveProjectChanges() {
    let service = SyncService(database: makeDatabase(baseURL: makeTemporaryDirectory()))
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/project-a")
    service.setCtoAttentionForTesting(CtoAttention(
      status: .awaitingInput,
      awaitingInput: true,
      since: "2026-07-31T00:00:00Z"
    ))

    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/project-b")

    XCTAssertEqual(service.ctoAttention, .idle)
  }

  /// The host writes `modelPreferences: null` whenever the stored pick is on a
  /// provider that cannot steer a live turn, so the decoder has to survive both
  /// a missing key and an explicit null — a force-unwrap here would crash the
  /// CTO tab on exactly the installs that need its picker.
  func testCtoIdentityDecodesNullModelPreferences() throws {
    let explicitNull = try JSONSerialization.data(withJSONObject: [
      "name": "CTO",
      "modelPreferences": NSNull(),
    ])
    let decodedNull = try JSONDecoder().decode(CtoIdentity.self, from: explicitNull)
    XCTAssertNil(decodedNull.modelPreferences)
    XCTAssertNil(decodedNull.provider)
    XCTAssertNil(decodedNull.model)
    XCTAssertNil(decodedNull.reasoningEffort)
    XCTAssertTrue(decodedNull.needsModelPick)

    let omitted = try JSONSerialization.data(withJSONObject: ["name": "CTO"])
    XCTAssertTrue(try JSONDecoder().decode(CtoIdentity.self, from: omitted).needsModelPick)

    let picked = try JSONSerialization.data(withJSONObject: [
      "name": "CTO",
      "modelPreferences": ["provider": "codex", "model": "gpt-5.5"],
    ])
    let decodedPicked = try JSONDecoder().decode(CtoIdentity.self, from: picked)
    XCTAssertFalse(decodedPicked.needsModelPick)
    XCTAssertEqual(decodedPicked.provider, "codex")
    XCTAssertEqual(decodedPicked.model, "gpt-5.5")
  }

  func testPendingWorkInputItemIdsTracksResolvedApprovalAndQuestionEvents() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .approvalRequest(description: "Run tests?", detail: nil, itemId: "approval-1", turnId: "turn-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .structuredQuestion(
          question: "Deploy?",
          options: [
            WorkPendingQuestionOption(label: "Yes", value: "Yes", description: nil),
            WorkPendingQuestionOption(label: "No", value: "No", description: nil),
          ],
          itemId: "question-1",
          turnId: "turn-1"
        )
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .pendingInputResolved(itemId: "approval-1", resolution: "accepted", turnId: "turn-1")
      ),
    ]

    XCTAssertEqual(pendingWorkInputItemIds(from: transcript), Set(["question-1"]))
  }

  func testParseWorkChatTranscriptDecodesSteerIdAndDeliveryState() {
    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-03-25T00:00:01.000Z","sequence":1,"event":{"type":"user_message","text":"ship it","turnId":"turn-1","steerId":"steer-1","deliveryState":"queued"}}
    {"sessionId":"chat-1","timestamp":"2026-03-25T00:00:02.000Z","sequence":2,"event":{"type":"system_notice","kind":"steer_cancelled","message":"Cancelled","steerId":"steer-1","turnId":"turn-1"}}
    """

    let transcript = parseWorkChatTranscript(raw)
    XCTAssertEqual(transcript.count, 2)

    guard case .userMessage(let text, _, _, let steerId, let deliveryState, _) = transcript[0].event else {
      return XCTFail("Expected user_message event.")
    }
    XCTAssertEqual(text, "ship it")
    XCTAssertEqual(steerId, "steer-1")
    XCTAssertEqual(deliveryState, "queued")

    guard case .systemNotice(_, _, _, _, let noticeSteerId) = transcript[1].event else {
      return XCTFail("Expected system_notice event.")
    }
    XCTAssertEqual(noticeSteerId, "steer-1")
  }

  func testCodexRecoveryPreservesChildSessionAndAdvertisedActions() throws {
    let eventObject: [String: Any] = [
      "type": "codex_turn_stalled",
      "turnId": "turn-child",
      "threadId": "thread-child",
      "reason": "no_output",
      "message": "Codex accepted the turn but has not streamed output yet.",
      "recoveryOptions": ["wait", "steer", "interrupt_retry_same_thread", "restart_resume_thread"],
      "sourceSessionId": "chat-child",
      "detectedAt": "2026-07-09T00:02:01.000Z",
      "turnStartedAt": "2026-07-09T00:00:01.000Z",
      "lastProgressAt": "2026-07-09T00:00:31.000Z",
      "automaticRecoveryAttempted": true,
    ]
    let decoded = try AgentChatEvent.decode(from: eventObject)
    guard case .codexTurnStalled(
      let turnId,
      let threadId,
      let reason,
      let message,
      let options,
      let sourceSessionId,
      let detectedAt,
      let turnStartedAt,
      let lastProgressAt,
      let automaticRecoveryAttempted
    ) = decoded else {
      return XCTFail("Expected a Codex stalled-turn event.")
    }
    XCTAssertEqual(turnId, "turn-child")
    XCTAssertEqual(threadId, "thread-child")
    XCTAssertEqual(reason, "no_output")
    XCTAssertEqual(sourceSessionId, "chat-child")
    XCTAssertEqual(options, ["wait", "steer", "interrupt_retry_same_thread", "restart_resume_thread"])
    XCTAssertEqual(detectedAt, "2026-07-09T00:02:01.000Z")
    XCTAssertEqual(turnStartedAt, "2026-07-09T00:00:01.000Z")
    XCTAssertEqual(lastProgressAt, "2026-07-09T00:00:31.000Z")
    XCTAssertEqual(automaticRecoveryAttempted, true)

    let mapped = makeWorkChatEvent(from: decoded)
    let envelope = WorkChatEnvelope(
      sessionId: "chat-parent",
      timestamp: "2026-07-09T00:00:01.000Z",
      sequence: 1,
      event: mapped
    )
    let card = try XCTUnwrap(buildWorkEventCards(from: [envelope]).first)
    XCTAssertEqual(card.kind, "codexRecovery")
    XCTAssertEqual(card.body, message)
    XCTAssertEqual(card.recoverySessionId, "chat-child")
    XCTAssertEqual(card.recoveryTurnId, "turn-child")
    XCTAssertEqual(card.recoveryOptions, options)
    XCTAssertEqual(card.recoveryContext?.reason, "no_output")
    XCTAssertEqual(card.recoveryContext?.automaticRecoveryAttempted, true)
    XCTAssertEqual(
      workCodexRecoveryPrimaryOptions(options ?? []),
      ["restart_resume_thread", "wait"]
    )
    XCTAssertEqual(
      workCodexRecoveryMoreOptions(options ?? []),
      ["steer", "interrupt_retry_same_thread"]
    )
    XCTAssertEqual(
      workQuietTurnActionLabel(for: "restart_resume_thread"),
      "Restart Codex"
    )
    XCTAssertEqual(workQuietTurnActionLabel(for: "wait"), "Keep waiting")

    let raw = #"{"sessionId":"chat-parent","timestamp":"2026-07-09T00:00:01.000Z","sequence":1,"event":{"type":"codex_turn_stalled","turnId":"turn-child","threadId":"thread-child","reason":"no_output","message":"Codex accepted the turn but has not streamed output yet.","recoveryOptions":["wait","steer","interrupt_retry_same_thread","restart_resume_thread"],"sourceSessionId":"chat-child","automaticRecoveryAttempted":true}}"#
    guard case .codexTurnStalled(_, let parsedOptions, let parsedTurnId, let parsedSourceSessionId, let parsedContext) = parseWorkChatTranscript(raw).first?.event else {
      return XCTFail("Expected transcript fallback to preserve the recovery event.")
    }
    XCTAssertEqual(parsedOptions, options)
    XCTAssertEqual(parsedTurnId, "turn-child")
    XCTAssertEqual(parsedSourceSessionId, "chat-child")
    XCTAssertTrue(parsedContext.automaticRecoveryAttempted)
  }

  func testUnprocessedMessageResolutionDecodesAndFoldsIntoOriginalBubble() throws {
    let decoded = try AgentChatEvent.decode(from: [
      "type": "user_message_resolution",
      "steerId": "steer-1",
      "action": "run_next",
      "state": "completed",
      "resolvedAt": "2026-07-09T00:01:00.000Z",
      "replacementMessageId": "message-2",
      "turnId": "turn-2",
    ])
    guard case .userMessageResolution(
      let steerId,
      let action,
      let state,
      let resolvedAt,
      let replacementMessageId,
      let turnId
    ) = decoded else {
      return XCTFail("Expected a durable user-message resolution event.")
    }
    XCTAssertEqual(steerId, "steer-1")
    XCTAssertEqual(action, "run_next")
    XCTAssertEqual(state, "completed")
    XCTAssertEqual(resolvedAt, "2026-07-09T00:01:00.000Z")
    XCTAssertEqual(replacementMessageId, "message-2")
    XCTAssertEqual(turnId, "turn-2")

    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:00:01.000Z","sequence":1,"event":{"type":"user_message","text":"Please keep going","turnId":"turn-1","steerId":"steer-1","deliveryState":"unprocessed","processed":false}}
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:01:00.000Z","sequence":2,"event":{"type":"user_message_resolution","steerId":"steer-1","action":"run_next","state":"completed","resolvedAt":"2026-07-09T00:01:00.000Z","replacementMessageId":"message-2","turnId":"turn-2"}}
    """
    let transcript = parseWorkChatTranscript(raw)
    XCTAssertEqual(transcript.count, 2)
    guard case .userMessageResolution = transcript[1].event else {
      return XCTFail("Expected fallback parsing to preserve the resolution event.")
    }

    let reloadedTranscript = mergeWorkChatTranscripts(
      base: [transcript[0]],
      live: [transcript[1]]
    )
    XCTAssertEqual(reloadedTranscript.count, 2)
    let messages = buildWorkChatMessages(from: reloadedTranscript)
    XCTAssertEqual(messages.count, 1)
    XCTAssertEqual(messages[0].steerId, "steer-1")
    XCTAssertEqual(messages[0].deliveryState, "unprocessed")
    XCTAssertEqual(messages[0].processed, false)
    XCTAssertEqual(messages[0].unprocessedResolution?.action, "run_next")
    XCTAssertEqual(messages[0].unprocessedResolution?.state, "completed")
    XCTAssertEqual(messages[0].unprocessedResolution?.replacementMessageId, "message-2")
    XCTAssertTrue(buildWorkEventCards(from: reloadedTranscript).isEmpty)
  }

  func testCtoLearnedDecodesOnBothPathsAndFoldsOneCardPerLearnId() throws {
    // Live envelope: an unknown area is dropped, the readable change stays.
    let decoded = try AgentChatEvent.decode(from: [
      "type": "cto_learned",
      "learnId": "learn-1",
      "turnId": "turn-1",
      "changes": [
        ["id": "c1", "area": "rules", "op": "added", "text": "Ask before landing"],
        ["id": "c2", "area": "future_area", "op": "added", "text": "?"],
      ],
    ])
    guard case .ctoLearned(let learnId, let changes, let turnId, _) = decoded else {
      return XCTFail("Expected a cto_learned event.")
    }
    XCTAssertEqual(learnId, "learn-1")
    XCTAssertEqual(changes.map(\.id), ["c1"])
    XCTAssertEqual(turnId, "turn-1")
    // No readable change: nothing draws.
    guard case .unknown = try AgentChatEvent.decode(from: [
      "type": "cto_learned", "learnId": "learn-2",
      "changes": [["id": "c1", "area": "rules", "op": "renamed", "text": "x"]],
    ]) else {
      return XCTFail("A row with no readable change must draw nothing.")
    }

    // Transcript path, then the Undo copy: one card, newest content, first place.
    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:00:01.000Z","sequence":1,"event":{"type":"cto_learned","learnId":"learn-1","turnId":"turn-1","changes":[{"id":"c1","area":"rules","op":"added","text":"Ask before landing"},{"id":"c2","area":"skill","op":"added","text":"release","detail":"Cut a release"}]}}
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:00:02.000Z","sequence":2,"event":{"type":"error","message":"boom","turnId":"turn-2"}}
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:05:00.000Z","sequence":3,"event":{"type":"cto_learned","learnId":"learn-1","turnId":"turn-1","changes":[{"id":"c1","area":"rules","op":"added","text":"Ask before landing","undone":true},{"id":"c2","area":"skill","op":"added","text":"release","detail":"Cut a release"}]}}
    """
    let transcript = parseWorkChatTranscript(raw)
    XCTAssertEqual(transcript.count, 3)
    let learned = buildWorkEventCards(from: transcript).filter { $0.kind == "ctoLearned" }
    XCTAssertEqual(learned.count, 1)
    XCTAssertEqual(learned.first?.timestamp, "2026-07-09T00:00:01.000Z")
    XCTAssertEqual(learned.first?.ctoLearned?.changes.map(\.undone), [true, false])
    XCTAssertEqual(learned.first?.ctoLearned?.changes.last?.detail, "Cut a release")
  }

  func testProviderNeutralTurnHealthWinsWhenLegacyAliasAlsoArrives() throws {
    let decoded = try AgentChatEvent.decode(from: [
      "type": "turn_health",
      "provider": "claude",
      "turnId": "turn-1",
      "state": "stalled",
      "reason": "no_output",
      "message": "The runtime accepted this turn but has not streamed output yet.",
      "turnStartedAt": "2026-07-09T00:00:00.000Z",
      "lastProgressAt": "2026-07-09T00:00:10.000Z",
      "detectedAt": "2026-07-09T00:01:00.000Z",
      "recoveryCount": 2,
      "supportedActions": ["wait", "nudge", "retry_same_runtime", "restart_resume"],
      "automaticRecoveryAttempted": true,
      "sourceSessionId": "chat-child",
    ])
    guard case .codexTurnStalled(
      _,
      let decodedOptions,
      _,
      let decodedSourceSessionId,
      let decodedContext
    ) = makeWorkChatEvent(from: decoded) else {
      return XCTFail("Expected provider-neutral health to map to the recovery UI.")
    }
    XCTAssertEqual(
      decodedOptions,
      ["wait", "steer", "interrupt_retry_same_thread", "restart_resume_thread"]
    )
    XCTAssertEqual(decodedSourceSessionId, "chat-child")
    XCTAssertEqual(decodedContext.provider, "claude")
    XCTAssertEqual(decodedContext.recoveryCount, 2)
    XCTAssertTrue(decodedContext.providerNeutral)

    let raw = """
    {"sessionId":"chat-parent","timestamp":"2026-07-09T00:01:00.000Z","sequence":1,"event":{"type":"turn_health","provider":"claude","turnId":"turn-1","state":"stalled","reason":"no_output","message":"Provider-neutral health","turnStartedAt":"2026-07-09T00:00:00.000Z","lastProgressAt":"2026-07-09T00:00:10.000Z","detectedAt":"2026-07-09T00:01:00.000Z","recoveryCount":2,"supportedActions":["wait","nudge","retry_same_runtime","restart_resume"],"automaticRecoveryAttempted":true,"sourceSessionId":"chat-child"}}
    {"sessionId":"chat-parent","timestamp":"2026-07-09T00:01:00.100Z","sequence":3,"event":{"type":"codex_turn_stalled","turnId":"turn-1","reason":"no_output","message":"Legacy alias","recoveryOptions":["wait","steer","interrupt_retry_same_thread","restart_resume_thread"],"sourceSessionId":"chat-child","automaticRecoveryAttempted":true}}
    """
    let cards = buildWorkEventCards(from: parseWorkChatTranscript(raw))
    XCTAssertEqual(cards.count, 1)
    XCTAssertEqual(cards[0].kind, "codexRecovery")
    XCTAssertEqual(cards[0].body, "Provider-neutral health")
    XCTAssertEqual(cards[0].recoveryOptions, decodedOptions)
    XCTAssertEqual(cards[0].recoverySessionId, "chat-child")
    XCTAssertEqual(cards[0].recoveryContext?.provider, "claude")
    XCTAssertEqual(cards[0].recoveryContext?.recoveryCount, 2)
    XCTAssertTrue(cards[0].recoveryContext?.providerNeutral == true)
    XCTAssertTrue(cards[0].recoveryTurnEnded)

    // Siblings share a turn id. Each neutral row arrives before either alias.
    let sibling = raw.replacingOccurrences(of: "chat-child", with: "chat-sibling")
      .replacingOccurrences(of: #""sequence":1"#, with: #""sequence":2"#)
      .replacingOccurrences(of: #""sequence":3"#, with: #""sequence":4"#)
    let childRows = raw.components(separatedBy: "\n")
    let siblingRows = sibling.components(separatedBy: "\n")
    let receipt = #"{"sessionId":"chat-parent","timestamp":"2026-07-09T00:02:00.000Z","sequence":5,"event":{"type":"turn_recovery","provider":"claude","sourceSessionId":"chat-child","turnId":"turn-1","action":"wait","state":"recovered","message":"Ended","at":"2026-07-09T00:02:00.000Z"}}"#
    let settled = buildWorkEventCards(from: parseWorkChatTranscript([childRows[0], siblingRows[0], childRows[1], siblingRows[1], receipt].joined(separator: "\n")))
    XCTAssertEqual(settled.filter { $0.kind == "codexRecovery" }.map(\.recoverySessionId), ["chat-sibling"])
    XCTAssertEqual(settled.first { $0.kind == "codexRecoveryReceipt" }?.recoveryReceipt?.sourceSessionId, "chat-child")
  }

  func testProviderNeutralRecoveryEventsDefaultOmittedCompatibilityFields() throws {
    let health = try AgentChatEvent.decode(from: [
      "type": "turn_health",
      "provider": "claude",
      "turnId": "turn-compat",
      "state": "stalled",
      "reason": "no_output",
      "message": "Waiting for output.",
      "turnStartedAt": "2026-07-09T00:00:00.000Z",
      "lastProgressAt": "2026-07-09T00:00:10.000Z",
      "detectedAt": "2026-07-09T00:01:00.000Z",
    ])
    guard case .turnHealth(
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      _,
      let recoveryCount,
      let supportedActions,
      let automaticRecoveryAttempted,
      _,
      _
    ) = health else {
      return XCTFail("Expected provider-neutral turn health.")
    }
    XCTAssertEqual(recoveryCount, 0)
    XCTAssertEqual(supportedActions, [])
    XCTAssertFalse(automaticRecoveryAttempted)

    let recovery = try AgentChatEvent.decode(from: [
      "type": "turn_recovery",
      "provider": "claude",
      "turnId": "turn-compat",
      "action": "wait",
      "state": "recovered",
      "message": "Output resumed.",
      "at": "2026-07-09T00:02:00.000Z",
    ])
    guard case .turnRecovery(_, _, _, _, _, let automatic, _, let count, let source) = recovery else {
      return XCTFail("Expected provider-neutral turn recovery.")
    }
    XCTAssertNil(source)
    XCTAssertFalse(automatic)
    XCTAssertEqual(count, 0)
  }

  func testUnprocessedResolutionUsesNewestTimestampInsteadOfArrayOrder() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-07-09T00:00:00.000Z",
        sequence: 1,
        event: .userMessage(
          text: "Run this next.",
          attachments: nil,
          turnId: "turn-1",
          steerId: "steer-1",
          deliveryState: "unprocessed",
          processed: false
        )
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-07-09T00:03:00.000Z",
        sequence: 3,
        event: .userMessageResolution(
          steerId: "steer-1",
          action: "run_next",
          state: "completed",
          resolvedAt: "2026-07-09T00:03:00.000Z",
          replacementMessageId: "message-2",
          turnId: "turn-2"
        )
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-07-09T00:02:00.000Z",
        sequence: 2,
        event: .userMessageResolution(
          steerId: "steer-1",
          action: "dismiss",
          state: "completed",
          resolvedAt: "2026-07-09T00:02:00.000Z",
          replacementMessageId: nil,
          turnId: "turn-1"
        )
      ),
    ]

    let message = buildWorkChatMessages(from: transcript).first
    XCTAssertEqual(message?.unprocessedResolution?.action, "run_next")
    XCTAssertEqual(message?.unprocessedResolution?.replacementMessageId, "message-2")
  }

  func testProviderNeutralRecoveryReceiptWinsWhenLegacyAliasAlsoArrives() throws {
    let decoded = try AgentChatEvent.decode(from: [
      "type": "turn_recovery",
      "provider": "claude",
      "turnId": "turn-1",
      "action": "restart_resume",
      "state": "recovered",
      "message": "Provider-neutral recovery receipt",
      "automatic": false,
      "at": "2026-07-09T00:02:00.000Z",
      "recoveryCount": 3,
    ])
    guard case .codexTurnRecovery(_, let decodedReceipt, _) = makeWorkChatEvent(from: decoded) else {
      return XCTFail("Expected provider-neutral recovery to map to the recovery receipt UI.")
    }
    XCTAssertTrue(decodedReceipt.providerNeutral)
    XCTAssertEqual(decodedReceipt.provider, "claude")
    XCTAssertEqual(decodedReceipt.recoveryCount, 3)

    let raw = """
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:02:00.000Z","sequence":1,"event":{"type":"turn_recovery","provider":"claude","turnId":"turn-1","action":"restart_resume","state":"recovered","message":"Provider-neutral recovery receipt","automatic":false,"at":"2026-07-09T00:02:00.000Z","recoveryCount":3}}
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:02:00.050Z","sequence":2,"event":{"type":"text","text":"Interleaved reply","turnId":"turn-2"}}
    {"sessionId":"chat-1","timestamp":"2026-07-09T00:02:00.100Z","sequence":3,"event":{"type":"codex_turn_recovery","turnId":"turn-1","action":"restart_resume_thread","state":"recovered","message":"Legacy recovery receipt","automatic":false,"at":"2026-07-09T00:02:00.100Z"}}
    """
    let transcript = parseWorkChatTranscript(raw)
    guard case .codexTurnRecovery(_, let fallbackReceipt, _) = transcript[0].event else {
      return XCTFail("Expected fallback parsing to preserve provider-neutral recovery.")
    }
    XCTAssertTrue(fallbackReceipt.providerNeutral)
    XCTAssertEqual(fallbackReceipt.provider, "claude")
    XCTAssertEqual(fallbackReceipt.recoveryCount, 3)

    let cards = buildWorkEventCards(from: transcript)
    XCTAssertEqual(cards.count, 1)
    XCTAssertEqual(cards[0].kind, "codexRecoveryReceipt")
    XCTAssertEqual(cards[0].title, "Restarted Claude")
    XCTAssertEqual(cards[0].body, "Provider-neutral recovery receipt")
    XCTAssertEqual(cards[0].recoveryReceipt?.action, "restart_resume")
    XCTAssertEqual(cards[0].recoveryReceipt?.provider, "claude")
    XCTAssertEqual(cards[0].recoveryReceipt?.recoveryCount, 3)
    XCTAssertTrue(cards[0].recoveryReceipt?.providerNeutral == true)
  }

  func testProviderNeutralRecoveryFallbackUsesNormalizedDefaultAction() {
    let raw = #"{"sessionId":"chat-1","timestamp":"2026-07-09T00:02:00.000Z","sequence":1,"event":{"type":"turn_recovery","provider":"claude","turnId":"turn-1","state":"recovered","message":"Recovered.","automatic":false,"at":"2026-07-09T00:02:00.000Z"}}"#
    guard case .codexTurnRecovery(_, let receipt, _) = parseWorkChatTranscript(raw).first?.event else {
      return XCTFail("Expected fallback recovery receipt.")
    }
    XCTAssertEqual(receipt.action, "restart_resume_thread")
  }

  func testDerivePendingWorkInputsReturnsApprovalsAndQuestionsInRequestOrder() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .approvalRequest(description: "Run tests?", detail: nil, itemId: "approval-1", turnId: "turn-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .structuredQuestion(
          question: "Deploy?",
          options: [
            WorkPendingQuestionOption(label: "Yes", value: "Yes", description: nil),
            WorkPendingQuestionOption(label: "No", value: "No", description: nil),
          ],
          itemId: "question-1",
          turnId: "turn-1"
        )
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .approvalRequest(description: "Push branch?", detail: nil, itemId: "approval-2", turnId: "turn-1")
      ),
    ]

    let items = derivePendingWorkInputs(from: transcript)
    XCTAssertEqual(items.map(\.itemId), ["approval-1", "question-1", "approval-2"])
  }

  func testDerivePendingWorkInputsRemovesResolvedItems() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .approvalRequest(description: "Run tests?", detail: nil, itemId: "approval-1", turnId: "turn-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .structuredQuestion(question: "Deploy?", options: [], itemId: "question-1", turnId: "turn-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .pendingInputResolved(itemId: "approval-1", resolution: "accepted", turnId: "turn-1")
      ),
    ]

    let items = derivePendingWorkInputs(from: transcript)
    XCTAssertEqual(items.map(\.itemId), ["question-1"])
  }

  func testDerivePendingWorkInputsParsesStructuredQuestionApprovalDetail() {
    let detail = """
    {
      "request": {
        "requestId": "0",
        "itemId": "approval-structured",
        "source": "codex",
        "kind": "structured_question",
        "title": "Input requested",
        "description": "Which surface should I inspect first?",
        "questions": [
          {
            "id": "focus_area",
            "header": "Focus",
            "question": "Which surface should I inspect first?",
            "allowsFreeform": true,
            "options": [
              {
                "label": "Mobile Work tab",
                "value": "mobile_work",
                "description": "Inspect the phone chat first."
              },
              {
                "label": "Desktop Work tab",
                "value": "desktop_work"
              }
            ]
          }
        ],
        "allowsFreeform": true,
        "blocking": true,
        "canProceedWithoutAnswer": false,
        "turnId": "turn-1"
      }
    }
    """
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:01.000Z",
        sequence: 1,
        event: .approvalRequest(
          description: "Which surface should I inspect first?",
          detail: detail,
          itemId: "approval-structured",
          turnId: "turn-1"
        )
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:02.000Z",
        sequence: 2,
        event: .done(status: "completed", summary: "", usage: nil, turnId: "turn-1", model: nil, modelId: nil)
      ),
    ]

    XCTAssertEqual(pendingWorkInputItemIds(from: transcript), Set(["approval-structured"]))

    let inputs = derivePendingWorkInputs(from: transcript)
    XCTAssertEqual(inputs.map(\.itemId), ["approval-structured"])
    guard case .question(let question) = inputs.first else {
      return XCTFail("Expected structured question approval to render as a question.")
    }
    XCTAssertEqual(question.questionId, "focus_area")
    XCTAssertEqual(question.question, "Which surface should I inspect first?")
    XCTAssertEqual(question.options.first?.label, "Mobile Work tab")
    XCTAssertEqual(question.options.first?.value, "mobile_work")
    XCTAssertEqual(question.options.first?.description, "Inspect the phone chat first.")
    XCTAssertTrue(question.allowsFreeform)
  }

  func testDerivePendingWorkSteersTracksQueuedEditsAndCancellations() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .userMessage(text: "ship it fast", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .systemNotice(kind: "info", message: "Message queued (#1) — will be sent after the current turn.", detail: nil, turnId: "turn-1", steerId: "steer-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:04.000Z",
        sequence: 4,
        event: .userMessage(text: "also run tests", attachments: nil, turnId: "turn-1", steerId: "steer-2", deliveryState: "queued", processed: nil)
      ),
    ]

    let steers = derivePendingWorkSteers(from: transcript)
    XCTAssertEqual(steers.map(\.id), ["steer-1", "steer-2"])
    XCTAssertEqual(steers.first?.text, "ship it fast")
  }

  func testDerivePendingWorkSteersClearsOnSystemNoticeAndDelivery() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "first", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .userMessage(text: "second", attachments: nil, turnId: "turn-1", steerId: "steer-2", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .systemNotice(kind: "steer_cancelled", message: "Cancelled", detail: nil, turnId: "turn-1", steerId: "steer-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:04.000Z",
        sequence: 4,
        event: .userMessage(text: "second", attachments: nil, turnId: "turn-1", steerId: "steer-2", deliveryState: "delivered", processed: nil)
      ),
    ]

    let steers = derivePendingWorkSteers(from: transcript)
    XCTAssertTrue(steers.isEmpty)
  }

  func testMakeWorkChatTranscriptClearsQueuedSteerWhenCommandLifecycleStarts() throws {
    let json = """
    {
      "sessionId": "chat-1",
      "capturedAt": "2026-09-20T00:00:00.000Z",
      "events": [
        {"sessionId":"chat-1","timestamp":"2026-09-20T00:00:01.000Z","sequence":1,"event":{"type":"user_message","text":"start the queued request","turnId":"turn-1","steerId":"steer-1","deliveryState":"queued"}},
        {"sessionId":"chat-1","timestamp":"2026-09-20T00:00:02.000Z","sequence":2,"event":{"type":"command_lifecycle","commandUuid":"command-1","status":"started","steerId":"steer-1","turnId":"turn-1"}}
      ],
      "truncated": false
    }
    """

    let snapshot = try JSONDecoder().decode(AgentChatEventHistorySnapshot.self, from: Data(json.utf8))
    let transcript = makeWorkChatTranscript(from: snapshot.events)

    XCTAssertEqual(transcript.last?.commandLifecycleStatus, "started")
    XCTAssertEqual(transcript.last?.commandLifecycleSteerId, "steer-1")
    XCTAssertTrue(derivePendingWorkSteers(from: transcript).isEmpty)
    XCTAssertEqual(pruneResolvedQueuedSteerEnvelopes(transcript).count, 1)
  }

  /// The staged strip is now the "you queued this" surface and nothing else. An
  /// atomically dispatched send writes a user message with an immediate
  /// delivery state (or none at all) and must never produce a strip entry —
  /// that was the visible symptom of the old two-step send, where every
  /// active-turn message flashed through the strip on its way out.
  func testDerivePendingWorkSteersIgnoresNonQueuedDeliveries() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "folded into the turn", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "inline", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .userMessage(text: "plain send", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:03.000Z",
        sequence: 3,
        event: .userMessage(text: "interrupted with this", attachments: nil, turnId: "turn-2", steerId: "steer-2", deliveryState: "delivered", processed: nil)
      ),
    ]

    XCTAssertTrue(derivePendingWorkSteers(from: transcript).isEmpty)

    // ...and one the user actually queued still shows up.
    let queued = transcript + [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:04.000Z",
        sequence: 4,
        event: .userMessage(text: "wait for the turn", attachments: nil, turnId: "turn-2", steerId: "steer-3", deliveryState: "queued", processed: nil)
      ),
    ]
    XCTAssertEqual(derivePendingWorkSteers(from: queued).map(\.id), ["steer-3"])
  }

  func testMergeWorkChatTranscriptsReplacesQueuedSteerEditInPlace() {
    let base = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
    ]
    let live = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship it fast", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
    ]

    let merged = mergeWorkChatTranscripts(base: base, live: live)
    XCTAssertEqual(merged.count, 1)
    guard case .userMessage(let text, _, _, _, _, _) = merged[0].event else {
      return XCTFail("Expected user_message event.")
    }
    XCTAssertEqual(text, "ship it fast")
  }

  func testPruneResolvedQueuedSteerEnvelopesDropsStaleQueuedRow() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship it", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .userMessage(text: "ship it", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "delivered", processed: nil)
      ),
    ]

    let pruned = pruneResolvedQueuedSteerEnvelopes(transcript)
    XCTAssertEqual(pruned.count, 1)
    guard case .userMessage(_, _, _, let steerId, let deliveryState, _) = pruned[0].event else {
      return XCTFail("Expected delivered user_message event.")
    }
    XCTAssertEqual(steerId, "steer-1")
    XCTAssertEqual(deliveryState, "delivered")
    XCTAssertTrue(derivePendingWorkSteers(from: pruned).isEmpty)
  }

  /// Regression: a `command_lifecycle` frame whose `status` is missing is an
  /// off-contract host (the wire type requires it). Comparing `!= "queued"`
  /// against a nil status treated "unknown" as "no longer queued" and dropped a
  /// steer row the user can still see waiting.
  func testPruneResolvedQueuedSteerEnvelopesKeepsQueuedRowWithoutALifecycleStatus() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship it", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil),
        commandLifecycleStatus: nil,
        commandLifecycleSteerId: nil
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .unknown(type: "command_lifecycle"),
        commandLifecycleStatus: nil,
        commandLifecycleSteerId: "steer-1"
      ),
    ]

    let pruned = pruneResolvedQueuedSteerEnvelopes(transcript)
    XCTAssertEqual(pruned.count, 2, "a statusless lifecycle frame must not resolve the steer")
    XCTAssertEqual(derivePendingWorkSteers(from: pruned).count, 1)
  }

  /// The contract case still resolves: an explicit non-queued status graduates
  /// the row.
  func testPruneResolvedQueuedSteerEnvelopesDropsQueuedRowOnStartedLifecycle() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:01.000Z",
        sequence: 1,
        event: .userMessage(text: "ship it", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 2,
        event: .unknown(type: "command_lifecycle"),
        commandLifecycleStatus: "started",
        commandLifecycleSteerId: "steer-1"
      ),
    ]

    XCTAssertTrue(derivePendingWorkSteers(from: pruneResolvedQueuedSteerEnvelopes(transcript)).isEmpty)
  }

  func testWorkTimelineHidesLocalEchoWhenQueuedSteerCoversSameText() {
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 1,
        event: .userMessage(text: "Stage me", attachments: nil, turnId: "turn-1", steerId: "steer-1", deliveryState: "queued", processed: nil)
      ),
    ]
    let timeline = buildWorkTimeline(
      transcript: transcript,
      fallbackEntries: [],
      toolCards: [],
      commandCards: [],
      fileChangeCards: [],
      eventCards: [],
      artifacts: [],
      localEchoMessages: [
        WorkLocalEchoMessage(text: "Stage me", timestamp: "2026-03-25T00:00:01.000Z", deliveryState: "queued"),
      ]
    )
    let userMessages = timeline.compactMap { entry -> String? in
      guard case .message(let message) = entry.payload, message.role == "user" else { return nil }
      return message.markdown
    }

    XCTAssertTrue(userMessages.isEmpty)
  }

  func testWorkTimelineHidesLocalEchoOnceTranscriptContainsSameUserMessage() {
    let prompt = "UI smoke test only. Reply exactly: mobile chat parity check."
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-03-25T00:00:02.000Z",
        sequence: 1,
        event: .userMessage(text: prompt, attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: nil)
      ),
    ]
    let timeline = buildWorkTimeline(
      transcript: transcript,
      fallbackEntries: [],
      toolCards: [],
      commandCards: [],
      fileChangeCards: [],
      eventCards: [],
      artifacts: [],
      localEchoMessages: [
        WorkLocalEchoMessage(text: "\n\(prompt)  ", timestamp: "2026-03-25T00:00:01.000Z"),
        WorkLocalEchoMessage(text: "Still waiting for host acknowledgement", timestamp: "2026-03-25T00:00:03.000Z"),
      ]
    )
    let userMessages = timeline.compactMap { entry -> String? in
      guard case .message(let message) = entry.payload, message.role == "user" else { return nil }
      return message.markdown
    }

    XCTAssertEqual(userMessages, [prompt, "Still waiting for host acknowledgement"])
  }

  func testWorkTimelineCarriesQueuedLocalEchoDeliveryState() {
    let timeline = buildWorkTimeline(
      transcript: [],
      fallbackEntries: [],
      toolCards: [],
      commandCards: [],
      fileChangeCards: [],
      eventCards: [],
      artifacts: [],
      localEchoMessages: [
        WorkLocalEchoMessage(
          text: "Send once the desktop is back",
          timestamp: "2026-03-25T00:00:03.000Z",
          deliveryState: "queued"
        ),
      ]
    )
    let message = timeline.compactMap { entry -> WorkChatMessage? in
      guard case .message(let message) = entry.payload else { return nil }
      return message
    }.first

    XCTAssertEqual(message?.markdown, "Send once the desktop is back")
    XCTAssertEqual(message?.deliveryState, "queued")
  }

  // MARK: - Mobile PR snapshot (prs sync contracts)

  func testPrMobileSnapshotDecodesStackCapabilities() throws {
    let json = """
    {
      "generatedAt": "2026-04-16T00:00:00Z",
      "prs": [
        {
          "id": "pr-root",
          "laneId": "lane-root",
          "projectId": "proj-1",
          "repoOwner": "owner",
          "repoName": "repo",
          "githubPrNumber": 1,
          "githubUrl": "https://github.com/owner/repo/pull/1",
          "githubNodeId": "PR_1",
          "title": "root",
          "state": "open",
          "baseBranch": "main",
          "headBranch": "feat/root",
          "checksStatus": "passing",
          "reviewStatus": "approved",
          "additions": 5,
          "deletions": 1,
          "lastSyncedAt": "2026-04-16T00:00:00Z",
          "createdAt": "2026-04-16T00:00:00Z",
          "updatedAt": "2026-04-16T00:00:00Z"
        }
      ],
      "stacks": [
        {
          "stackId": "stack:lane-root",
          "rootLaneId": "lane-root",
          "size": 2,
          "prCount": 2,
          "members": [
            {
              "laneId": "lane-root",
              "laneName": "root",
              "parentLaneId": null,
              "depth": 0,
              "role": "root",
              "dirty": false,
              "prId": "pr-root",
              "prNumber": 1,
              "prState": "open",
              "prTitle": "root",
              "baseBranch": "main",
              "headBranch": "feat/root",
              "checksStatus": "passing",
              "reviewStatus": "approved"
            },
            {
              "laneId": "lane-child",
              "laneName": "child",
              "parentLaneId": "lane-root",
              "depth": 1,
              "role": "leaf",
              "dirty": true,
              "prId": "pr-child",
              "prNumber": 2,
              "prState": "draft",
              "prTitle": "child",
              "baseBranch": "feat/root",
              "headBranch": "feat/child",
              "checksStatus": "failing",
              "reviewStatus": "none"
            }
          ]
        }
      ],
      "capabilities": {
        "pr-root": {
          "prId": "pr-root",
          "canOpenInGithub": true,
          "canMerge": true,
          "canClose": true,
          "canReopen": false,
          "canRequestReviewers": true,
          "canRerunChecks": true,
          "canComment": true,
          "canUpdateDescription": true,
          "canDelete": true,
          "mergeBlockedReason": null,
          "requiresLive": true
        },
        "pr-child": {
          "prId": "pr-child",
          "canOpenInGithub": true,
          "canMerge": false,
          "canClose": true,
          "canReopen": false,
          "canRequestReviewers": true,
          "canRerunChecks": true,
          "canComment": true,
          "canUpdateDescription": true,
          "canDelete": true,
          "mergeBlockedReason": "Draft PRs cannot be merged until marked ready for review.",
          "requiresLive": true
        }
      },
      "createCapabilities": {
        "canCreateAny": true,
        "defaultBaseBranch": "main",
        "lanes": [
          {
            "laneId": "lane-new",
            "laneName": "new",
            "parentLaneId": null,
            "repoOwner": null,
            "repoName": null,
            "defaultBaseBranch": "main",
            "defaultTitle": "new",
            "dirty": false,
            "commitsAheadOfBase": 0,
            "hasExistingPr": false,
            "canCreate": true,
            "blockedReason": null
          },
          {
            "laneId": "lane-blocked",
            "laneName": "blocked",
            "parentLaneId": null,
            "repoOwner": null,
            "repoName": null,
            "defaultBaseBranch": "main",
            "defaultTitle": "blocked",
            "dirty": false,
            "commitsAheadOfBase": 2,
            "hasExistingPr": true,
            "canCreate": false,
            "blockedReason": "Lane already has an open PR (#7)."
          }
        ]
      },
      "live": true
    }
    """

    let data = Data(json.utf8)
    let decoder = JSONDecoder()
    let snapshot = try decoder.decode(PrMobileSnapshot.self, from: data)

    XCTAssertEqual(snapshot.generatedAt, "2026-04-16T00:00:00Z")
    XCTAssertTrue(snapshot.live)
    XCTAssertEqual(snapshot.prs.count, 1)
    XCTAssertEqual(snapshot.prs.first?.id, "pr-root")

    // Stacks
    XCTAssertEqual(snapshot.stacks.count, 1)
    let stack = snapshot.stacks[0]
    XCTAssertEqual(stack.rootLaneId, "lane-root")
    XCTAssertEqual(stack.members.count, 2)
    XCTAssertEqual(stack.members[0].role, "root")
    XCTAssertEqual(stack.members[0].depth, 0)
    XCTAssertEqual(stack.members[0].prNumber, 1)
    XCTAssertFalse(stack.members[0].dirty)
    XCTAssertEqual(stack.members[1].role, "leaf")
    XCTAssertTrue(stack.members[1].dirty)
    XCTAssertEqual(stack.members[1].checksStatus, "failing")

    // Capabilities
    XCTAssertNotNil(snapshot.capabilities["pr-root"])
    XCTAssertTrue(snapshot.capabilities["pr-root"]?.canMerge ?? false)
    XCTAssertNil(snapshot.capabilities["pr-root"]?.mergeBlockedReason ?? nil)
    XCTAssertFalse(snapshot.capabilities["pr-child"]?.canMerge ?? true)
    XCTAssertEqual(
      snapshot.capabilities["pr-child"]?.mergeBlockedReason,
      "Draft PRs cannot be merged until marked ready for review."
    )

    // Create capabilities
    XCTAssertTrue(snapshot.createCapabilities.canCreateAny)
    XCTAssertEqual(snapshot.createCapabilities.defaultBaseBranch, "main")
    XCTAssertEqual(snapshot.createCapabilities.lanes.count, 2)
    let blocked = snapshot.createCapabilities.lanes.first(where: { $0.laneId == "lane-blocked" })
    XCTAssertNotNil(blocked)
    XCTAssertFalse(blocked?.canCreate ?? true)
    XCTAssertTrue(blocked?.hasExistingPr ?? false)
    XCTAssertTrue((blocked?.blockedReason ?? "").contains("#7"))

  }

  func testPrMobileSnapshotTolerantOfEmptyHostState() throws {
    let json = """
    {
      "generatedAt": "2026-04-16T00:00:00Z",
      "prs": [],
      "stacks": [],
      "capabilities": {},
      "createCapabilities": {
        "canCreateAny": false,
        "defaultBaseBranch": null,
        "lanes": []
      },
      "live": true
    }
    """

    let snapshot = try JSONDecoder().decode(PrMobileSnapshot.self, from: Data(json.utf8))
    XCTAssertTrue(snapshot.prs.isEmpty)
    XCTAssertTrue(snapshot.stacks.isEmpty)
    XCTAssertTrue(snapshot.capabilities.isEmpty)
    XCTAssertFalse(snapshot.createCapabilities.canCreateAny)
    XCTAssertNil(snapshot.createCapabilities.defaultBaseBranch)
  }

  func testPrCreateCapabilitiesPreserveUnknownLegacyAheadCount() throws {
    let json = """
    {
      "canCreateAny": true,
      "defaultBaseBranch": "main",
      "lanes": [
        {
          "laneId": "lane-legacy",
          "laneName": "legacy",
          "parentLaneId": null,
          "repoOwner": null,
          "repoName": null,
          "defaultBaseBranch": "main",
          "defaultTitle": "legacy",
          "dirty": false,
          "hasExistingPr": false,
          "canCreate": true,
          "blockedReason": null
        }
      ]
    }
    """

    let capabilities = try JSONDecoder().decode(PrCreateCapabilities.self, from: Data(json.utf8))
    XCTAssertEqual(capabilities.lanes.first?.laneId, "lane-legacy")
    XCTAssertNil(capabilities.lanes.first?.commitsAheadOfBase)
  }

  func testPrActionCapabilitiesGateMergeAndSurfaceBlockedReason() {
    let capabilitiesAllow = PrActionCapabilities(
      prId: "pr-1",
      canOpenInGithub: true,
      canMerge: true,
      canClose: true,
      canReopen: false,
      canRequestReviewers: true,
      canRerunChecks: true,
      canComment: true,
      canUpdateDescription: true,
      canDelete: true,
      mergeBlockedReason: nil,
      requiresLive: true
    )

    let capabilitiesBlock = PrActionCapabilities(
      prId: "pr-1",
      canOpenInGithub: true,
      canMerge: false,
      canClose: true,
      canReopen: false,
      canRequestReviewers: true,
      canRerunChecks: true,
      canComment: true,
      canUpdateDescription: true,
      canDelete: true,
      mergeBlockedReason: "Required checks are failing.",
      requiresLive: true
    )

    XCTAssertTrue(capabilitiesAllow.canMerge)
    XCTAssertNil(capabilitiesAllow.mergeBlockedReason)
    XCTAssertFalse(capabilitiesBlock.canMerge)
    XCTAssertEqual(capabilitiesBlock.mergeBlockedReason, "Required checks are failing.")

    // When capabilities drive the view, canMerge=false must short-circuit
    // regardless of the legacy PrActionAvailability state.
    let availabilityForOpen = PrActionAvailability(prState: "open")
    XCTAssertTrue(availabilityForOpen.showsMerge)
    XCTAssertTrue(availabilityForOpen.mergeEnabled)

    // Emulate the derivation used by the Overview merge rail.
    let mergeable = true
    let effectiveMergeEnabled = capabilitiesBlock.canMerge && mergeable
    XCTAssertFalse(effectiveMergeEnabled)
  }

  private func makeTemporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func makeDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists lanes (
        id text primary key,
        project_id text not null default '',
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        attached_root_path text,
        is_edit_protected integer not null default 0,
        parent_lane_id text,
        color text,
        icon text,
        tags_json text,
        folder text,
        status text not null default 'active',
        created_at text not null,
        archived_at text
      );
      create table if not exists lane_state_snapshots (
        lane_id text primary key,
        dirty integer not null default 0,
        ahead integer not null default 0,
        behind integer not null default 0,
        remote_behind integer not null default -1,
        rebase_in_progress integer not null default 0,
        agent_summary_json text,
        updated_at text not null default ''
      );
    """)
  }

  private func makeProjectLaneForeignKeyDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      create table if not exists lanes (
        id text primary key,
        project_id text not null,
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        attached_root_path text,
        is_edit_protected integer not null default 0,
        parent_lane_id text,
        color text,
        icon text,
        tags_json text,
        folder text,
        status text not null,
        created_at text not null,
        archived_at text,
        foreign key(project_id) references projects(id)
      );
    """)
  }

  private func makeTerminalSessionSyncDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      create table if not exists lanes (
        id text primary key,
        project_id text not null,
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        attached_root_path text,
        is_edit_protected integer not null default 0,
        parent_lane_id text,
        color text,
        icon text,
        tags_json text,
        folder text,
        status text not null,
        created_at text not null,
        archived_at text,
        foreign key(project_id) references projects(id)
      );
      create table if not exists terminal_sessions (
        id text primary key,
        lane_id text not null,
        lane_name text not null default '',
        pty_id text,
        tracked integer not null default 1,
        goal text,
        tool_type text,
        pinned integer not null default 0,
        title text not null,
        started_at text not null,
        ended_at text,
        exit_code integer,
        transcript_path text not null,
        head_sha_start text,
        head_sha_end text,
        status text not null,
        last_output_preview text,
        last_output_at text,
        summary text,
        resume_command text,
        resume_metadata_json text,
        manually_named integer not null default 0,
        foreign key(lane_id) references lanes(id)
      );
    """)
  }

  private func makeConflictPredictionsDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists conflict_predictions (
        id text primary key,
        project_id text not null default '',
        lane_a_id text not null default '',
        lane_b_id text,
        status text not null default '',
        conflicting_files_json text,
        overlap_files_json text,
        lane_a_sha text,
        lane_b_sha text,
        predicted_at text not null default '',
        expires_at text
      );
    """)
  }

  private func makeLaneHydrationDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      create table if not exists lanes (
        id text primary key,
        project_id text not null,
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        attached_root_path text,
        is_edit_protected integer not null default 0,
        parent_lane_id text,
        color text,
        icon text,
        tags_json text,
        folder text,
        status text not null,
        created_at text not null,
        archived_at text
      );
      create table if not exists lane_state_snapshots (
        lane_id text primary key,
        dirty integer not null default 0,
        ahead integer not null default 0,
        behind integer not null default 0,
        remote_behind integer not null default -1,
        rebase_in_progress integer not null default 0,
        agent_summary_json text,
        updated_at text not null
      );
    """)
  }

  private func makeControllerHydrationDatabase(baseURL: URL) -> DatabaseService {
    DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      create table if not exists lanes (
        id text primary key,
        project_id text not null,
        name text not null,
        description text,
        lane_type text not null,
        base_ref text not null,
        branch_ref text not null,
        worktree_path text not null,
        attached_root_path text,
        is_edit_protected integer not null default 0,
        parent_lane_id text,
        color text,
        icon text,
        tags_json text,
        folder text,
        status text not null,
        created_at text not null,
        archived_at text
      );
      create table if not exists lane_state_snapshots (
        lane_id text primary key,
        dirty integer not null default 0,
        ahead integer not null default 0,
        behind integer not null default 0,
        remote_behind integer not null default -1,
        rebase_in_progress integer not null default 0,
        agent_summary_json text,
        updated_at text not null
      );
      create table if not exists terminal_sessions (
        id text primary key,
        lane_id text not null,
        lane_name text not null default '',
        pty_id text,
        tracked integer not null default 1,
        goal text,
        tool_type text,
        pinned integer not null default 0,
        title text not null,
        started_at text not null,
        ended_at text,
        exit_code integer,
        transcript_path text not null,
        head_sha_start text,
        head_sha_end text,
        status text not null,
        last_output_preview text,
        last_output_at text,
        summary text,
        resume_command text
      );
      create table if not exists session_deltas (
        session_id text primary key,
        project_id text not null,
        lane_id text not null,
        started_at text not null,
        ended_at text,
        head_sha_start text,
        head_sha_end text,
        files_changed integer not null,
        insertions integer not null,
        deletions integer not null,
        touched_files_json text not null,
        failure_lines_json text not null,
        computed_at text not null
      );
      create table if not exists pull_requests (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        repo_owner text not null,
        repo_name text not null,
        github_pr_number integer not null,
        github_url text not null,
        github_node_id text,
        title text,
        state text not null,
        base_branch text not null,
        head_branch text not null,
        checks_status text,
        review_status text,
        additions integer not null default 0,
        deletions integer not null default 0,
        last_synced_at text,
        created_at text not null,
        updated_at text not null
      );
      create table if not exists pull_request_snapshots (
        pr_id text primary key,
        detail_json text,
        status_json text,
        checks_json text,
        reviews_json text,
        comments_json text,
        files_json text,
        updated_at text not null
      );
    """)
  }

  private func insertHydrationProjectGraph(into database: DatabaseService) throws {
    try database.executeSqlForTesting("""
      insert into projects (
        id, root_path, display_name, default_base_ref, created_at, last_opened_at
      ) values (
        'project-1', '/tmp/project', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z'
      );
      insert into lanes (
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
        status, created_at, archived_at
      ) values (
        'lane-primary', 'project-1', 'Primary', null, 'primary', 'main', 'main', '/tmp/project',
        null, 1, null, null, null, null, null,
        'active', '2026-03-17T00:00:00.000Z', null
      );
      insert into lane_state_snapshots (
        lane_id, dirty, ahead, behind, remote_behind, rebase_in_progress, agent_summary_json, updated_at
      ) values (
        'lane-primary', 0, 0, 0, 0, 0, null, '2026-03-17T00:00:00.000Z'
      );
    """)
  }

  // MARK: - pull_requests replication (soft-detach columns)

  /// Every column desktop can write to `pull_requests` must exist on the phone.
  /// cr-sqlite raises on an unknown `cid`, which nacks the whole changeset batch and
  /// stalls replication for the device until an app update ships — so this is a sync
  /// liveness test, not a feature test.
  private func pullRequestChangeRows(prId: String, siteId: String) -> [CrsqlChangeRow] {
    let pk = packedDesktopTextPrimaryKey(prId)
    let columns: [(String, SyncScalarValue)] = [
      ("project_id", .string("proj-1")),
      ("lane_id", .string("lane-deleted")),
      ("repo_owner", .string("arul28")),
      ("repo_name", .string("ADE")),
      ("github_pr_number", .number(988)),
      ("github_url", .string("https://github.com/arul28/ADE/pull/988")),
      ("state", .string("merged")),
      ("base_branch", .string("main")),
      ("head_branch", .string("ade/auto-naming")),
      ("additions", .number(412)),
      ("deletions", .number(88)),
      ("created_at", .string("2026-07-20T00:00:00.000Z")),
      ("updated_at", .string("2026-07-29T00:00:00.000Z")),
      ("merged_at", .string("2026-07-29T00:00:00.000Z")),
      // Columns desktop has written for a while that the phone historically lacked.
      ("merge_conflicts", .number(0)),
      ("behind_base_by", .number(0)),
      // Soft-detach + merge-outcome columns.
      ("detached_at", .string("2026-07-30T00:00:00.000Z")),
      ("detached_lane_name", .string("auto-naming")),
      ("detached_lane_color", .string("#4ADE80")),
      ("detached_provenance", .string("{\"chats\":3,\"artifacts\":2,\"checkpoints\":5}")),
      ("merged_by_login", .string("arul")),
      ("merged_by_avatar_url", .string("https://avatars.githubusercontent.com/arul")),
      ("merge_method", .string("squash")),
      ("commit_count", .number(12)),
      ("changed_files", .number(9)),
    ]
    return columns.enumerated().map { index, column in
      CrsqlChangeRow(
        table: "pull_requests",
        pk: pk,
        cid: column.0,
        val: column.1,
        colVersion: 1,
        dbVersion: 2,
        siteId: siteId,
        cl: 1,
        seq: index
      )
    }
  }

  func testDatabaseAppliesPullRequestDetachColumnsFromDesktop() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    XCTAssertNil(database.initializationError)

    let rows = pullRequestChangeRows(prId: "pr-detached-sync", siteId: "b00e9b92c864a27958669c1595fcb2c3")
    let result = try database.applyChanges(rows)

    XCTAssertEqual(result.appliedCount, rows.count)
    XCTAssertEqual(result.touchedTables, ["pull_requests"])
    XCTAssertFalse(database.skippedUnknownSyncTables.contains("pull_requests"))

    let replayed = database.exportChangesSince(version: 0).filter { $0.table == "pull_requests" }
    XCTAssertEqual(replayed.count, rows.count)
    XCTAssertEqual(replayed.first(where: { $0.cid == "detached_lane_name" })?.val, .string("auto-naming"))
    XCTAssertEqual(replayed.first(where: { $0.cid == "merge_method" })?.val, .string("squash"))
    // The two columns desktop already wrote before this shipped.
    XCTAssertNotNil(replayed.first(where: { $0.cid == "merge_conflicts" }))
    XCTAssertNotNil(replayed.first(where: { $0.cid == "behind_base_by" }))

    database.close()
  }

  func testDatabaseBootstrapUpgradesLegacyPullRequestsForDetachColumns() throws {
    // A phone that installed before these columns existed must migrate on launch,
    // then accept a changeset that carries them. Without the migration the batch
    // throws and replication stops for good.
    let baseURL = makeTemporaryDirectory()
    let legacyDatabase = DatabaseService(baseURL: baseURL, bootstrapSQL: """
      create table if not exists pull_requests (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        repo_owner text not null,
        repo_name text not null,
        github_pr_number integer not null,
        github_url text not null,
        state text not null,
        base_branch text not null,
        head_branch text not null,
        additions integer not null default 0,
        deletions integer not null default 0,
        created_at text not null,
        updated_at text not null
      );
    """)
    XCTAssertNil(legacyDatabase.initializationError)
    legacyDatabase.close()

    // Reopen with the real production bootstrap + ensureColumn migrations.
    let upgradedDatabase = DatabaseService(baseURL: baseURL)
    XCTAssertNil(upgradedDatabase.initializationError)

    let rows = pullRequestChangeRows(prId: "pr-legacy-upgrade", siteId: "b00e9b92c864a27958669c1595fcb2c3")
    let result = try upgradedDatabase.applyChanges(rows)

    XCTAssertEqual(result.appliedCount, rows.count)
    XCTAssertFalse(upgradedDatabase.skippedUnknownSyncTables.contains("pull_requests"))

    let replayed = upgradedDatabase.exportChangesSince(version: 0).filter { $0.table == "pull_requests" }
    XCTAssertEqual(replayed.first(where: { $0.cid == "detached_provenance" })?.val,
                   .string("{\"chats\":3,\"artifacts\":2,\"checkpoints\":5}"))

    upgradedDatabase.close()
  }

  private func packedDesktopTextPrimaryKey(_ value: String) -> SyncScalarValue {
    .bytes(SyncScalarBytes(type: "bytes", base64: packedDesktopTextPrimaryKeyData(value).base64EncodedString()))
  }

  private func packedDesktopTextPrimaryKeyData(_ value: String) -> Data {
    var bytes = Data([0x01, 0x0b, UInt8(value.utf8.count)])
    bytes.append(contentsOf: value.utf8)
    return bytes
  }

  private func makeLaneListSnapshot(
    id: String,
    name: String,
    laneType: String,
    baseRef: String,
    branchRef: String,
    worktreePath: String,
    description: String?,
    status: LaneStatus,
    runtime: LaneRuntimeSummary,
    stateSnapshot: LaneStateSnapshotSummary? = nil,
    createdAt: String,
    archivedAt: String?
  ) -> LaneListSnapshot {
    LaneListSnapshot(
      lane: LaneSummary(
        id: id,
        name: name,
        description: description,
        laneType: laneType,
        baseRef: baseRef,
        branchRef: branchRef,
        worktreePath: worktreePath,
        attachedRootPath: laneType == "attached" ? worktreePath : nil,
        isEditProtected: false,
        status: status,
        color: nil,
        icon: nil,
        tags: [],
        folder: nil,
        createdAt: createdAt,
        archivedAt: archivedAt
      ),
      runtime: runtime,
      conflictStatus: nil,
      stateSnapshot: stateSnapshot
    )
  }

  private func countRows(in baseURL: URL, table: String) throws -> Int {
    let dbURL = baseURL.appendingPathComponent("ADE", isDirectory: true).appendingPathComponent("ade.db")
    var handle: OpaquePointer?
    XCTAssertEqual(sqlite3_open(dbURL.path, &handle), SQLITE_OK)
    defer { sqlite3_close(handle) }

    var statement: OpaquePointer?
    XCTAssertEqual(sqlite3_prepare_v2(handle, "select count(*) from \(table)", -1, &statement, nil), SQLITE_OK)
    defer { sqlite3_finalize(statement) }
    XCTAssertEqual(sqlite3_step(statement), SQLITE_ROW)
    return Int(sqlite3_column_int64(statement, 0))
  }

  private func textValue(in baseURL: URL, table: String, column: String, id: String) throws -> String? {
    let dbURL = baseURL.appendingPathComponent("ADE", isDirectory: true).appendingPathComponent("ade.db")
    var handle: OpaquePointer?
    XCTAssertEqual(sqlite3_open(dbURL.path, &handle), SQLITE_OK)
    defer { sqlite3_close(handle) }

    var statement: OpaquePointer?
    XCTAssertEqual(sqlite3_prepare_v2(handle, "select \(column) from \(table) where id = ? limit 1", -1, &statement, nil), SQLITE_OK)
    defer { sqlite3_finalize(statement) }
    sqlite3_bind_text(statement, 1, (id as NSString).utf8String, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
    guard sqlite3_step(statement) == SQLITE_ROW else { return nil }
    guard let raw = sqlite3_column_text(statement, 0) else { return nil }
    return String(cString: raw)
  }

  private func tableExists(in baseURL: URL, table: String) throws -> Bool {
    let dbURL = baseURL.appendingPathComponent("ADE", isDirectory: true).appendingPathComponent("ade.db")
    var handle: OpaquePointer?
    XCTAssertEqual(sqlite3_open(dbURL.path, &handle), SQLITE_OK)
    defer { sqlite3_close(handle) }

    var statement: OpaquePointer?
    XCTAssertEqual(
      sqlite3_prepare_v2(handle, "select 1 from sqlite_master where type = 'table' and name = ? limit 1", -1, &statement, nil),
      SQLITE_OK
    )
    defer { sqlite3_finalize(statement) }
    sqlite3_bind_text(statement, 1, (table as NSString).utf8String, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
    return sqlite3_step(statement) == SQLITE_ROW
  }

  private struct DummyHydrationPayload: Decodable {
    let refreshedCount: Int
  }

  private func makeAgentChatSessionSummary(
    sessionId: String = "chat-1",
    laneId: String = "lane-1",
    provider: String = "codex",
    model: String = "gpt-5.4",
    title: String? = nil,
    status: String,
    awaitingInput: Bool? = nil,
    archivedAt: String? = nil,
    lastActivityAt: String = recentIso8601Fixture(),
    pendingInputItemId: String? = nil,
    permissionMode: String? = nil,
    opencodePermissionMode: String? = nil
  ) -> AgentChatSessionSummary {
    AgentChatSessionSummary(
      sessionId: sessionId,
      laneId: laneId,
      provider: provider,
      model: model,
      modelId: nil,
      sessionProfile: nil,
      title: title,
      goal: nil,
      reasoningEffort: nil,
      codexFastMode: nil,
      fastMode: nil,
      executionMode: nil,
      permissionMode: permissionMode,
      interactionMode: nil,
      claudePermissionMode: nil,
      codexApprovalPolicy: nil,
      codexSandbox: nil,
      codexConfigSource: nil,
      opencodePermissionMode: opencodePermissionMode,
      droidPermissionMode: nil,
      cursorModeSnapshot: nil,
      cursorModeId: nil,
      cursorConfigValues: nil,
      identityKey: nil,
      surface: nil,
      automationId: nil,
      automationRunId: nil,
      capabilityMode: nil,
      computerUse: nil,
      completion: nil,
      status: status,
      idleSinceAt: nil,
      startedAt: "2026-03-25T00:00:00.000Z",
      endedAt: nil,
      archivedAt: archivedAt,
      lastActivityAt: lastActivityAt,
      lastOutputPreview: nil,
      summary: nil,
      awaitingInput: awaitingInput,
      pendingInputItemId: pendingInputItemId,
      threadId: nil,
      requestedCwd: nil
    )
  }

  private func makeTerminalSessionSummary(
    id: String = "chat-1",
    laneId: String = "lane-1",
    laneName: String = "feature/work",
    toolType: String?,
    runtimeState: String = "running",
    status: String = "running",
    title: String = "Codex chat",
    lastOutputPreview: String? = nil,
    startedAt: String = recentIso8601Fixture(),
    resumeCommand: String? = nil,
    resumeMetadata: TerminalResumeMetadata? = nil,
    archivedAt: String? = nil,
    chatSessionId: String? = nil
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: id,
      laneId: laneId,
      laneName: laneName,
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: toolType,
      title: title,
      status: status,
      startedAt: startedAt,
      endedAt: nil,
      archivedAt: archivedAt,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: lastOutputPreview,
      summary: nil,
      runtimeState: runtimeState,
      resumeCommand: resumeCommand,
      resumeMetadata: resumeMetadata,
      chatIdleSinceAt: nil,
      chatSessionId: chatSessionId
    )
  }

  private func makeLaneSummary(
    id: String,
    name: String,
    laneType: String,
    branchRef: String
  ) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: laneType,
      baseRef: "main",
      branchRef: branchRef,
      worktreePath: "/tmp/\(id)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(
        dirty: false,
        ahead: 0,
        behind: 0,
        remoteBehind: 0,
        rebaseInProgress: false
      ),
      color: nil,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: "2026-03-25T00:00:00.000Z",
      archivedAt: nil
    )
  }

  private func jsonDictionary<T: Encodable>(from value: T) throws -> [String: Any] {
    let data = try JSONEncoder().encode(value)
    let raw = try JSONSerialization.jsonObject(with: data, options: [])
    guard let dict = raw as? [String: Any] else {
      throw NSError(domain: "ADETests", code: 1, userInfo: [NSLocalizedDescriptionKey: "Expected dictionary JSON payload."])
    }
    return dict
  }

  // MARK: - Chat polish helpers (Task #14)

  func testAgentChatEventContextCompactDecodesEnrichedLiveSyncFields() throws {
    let json = """
    {
      "type": "context_compact",
      "trigger": "auto",
      "state": "completed",
      "turnId": "turn-2",
      "compactionId": "item-1",
      "preTokens": 142000,
      "postTokens": 38000,
      "durationMs": 12000,
      "provider": "codex",
      "sessionCompactionCount": 2
    }
    """
    let event = try JSONDecoder().decode(AgentChatEvent.self, from: Data(json.utf8))
    guard case let .contextCompact(trigger, preTokens, postTokens, durationMs, provider, sessionCompactionCount, compactionId, state, turnId) = event else {
      return XCTFail("Expected contextCompact event")
    }
    XCTAssertEqual(trigger, .auto)
    XCTAssertEqual(preTokens, 142_000)
    XCTAssertEqual(postTokens, 38_000)
    XCTAssertEqual(durationMs, 12_000)
    XCTAssertEqual(provider, "codex")
    XCTAssertEqual(sessionCompactionCount, 2)
    XCTAssertEqual(compactionId, "item-1")
    XCTAssertEqual(state, .completed)
    XCTAssertEqual(turnId, "turn-2")

    let mapped = makeWorkChatEvent(from: event)
    guard case let .contextCompact(summary, isInProgress, mappedPostTokens, mappedTurnId, mappedCompactionId) = mapped else {
      return XCTFail("Expected mapped contextCompact event")
    }
    XCTAssertFalse(isInProgress)
    XCTAssertEqual(mappedPostTokens, 38_000)
    XCTAssertEqual(mappedTurnId, "turn-2")
    XCTAssertEqual(mappedCompactionId, "item-1")
    XCTAssertTrue(summary.contains("provider:codex"))
    XCTAssertTrue(summary.contains("142k → 38k"))
    XCTAssertTrue(summary.contains("duration:12000ms"))
    XCTAssertTrue(summary.contains("sessionCount:2"))
  }

  // MARK: - Timeline dedup + ask_user regression tests

  func testPendingWorkQuestionFromApprovalPopulatesNestedStructuredQuestionFields() {
    let detail = """
    {
      "request": {
        "itemId": "approval-rich",
        "kind": "structured_question",
        "title": "Which surface should I inspect?",
        "description": "The transcript has multiple affected surfaces.",
        "impact": "Only the chosen surface is rebuilt.",
        "defaultAssumption": "Desktop",
        "questions": [
          {
            "id": "surface",
            "question": "Pick a surface",
            "allowsFreeform": false,
            "multiSelect": false,
            "isSecret": false,
            "impact": "Rebuild scope",
            "options": [
              {
                "label": "Mobile",
                "value": "mobile",
                "description": "iOS and Android cards.",
                "recommended": true,
                "preview": "## Mobile plan\\n- iOS\\n- Android",
                "previewFormat": "markdown"
              },
              {
                "label": "Desktop",
                "value": "desktop"
              }
            ]
          }
        ]
      }
    }
    """

    let model = pendingWorkQuestionFromApproval(
      description: "Which surface should I inspect?",
      detail: detail,
      itemId: "approval-rich"
    )

    guard let model else {
      return XCTFail("Expected a populated pending question model.")
    }
    XCTAssertEqual(model.id, "approval-rich")
    XCTAssertEqual(model.questionId, "surface")
    XCTAssertEqual(model.title, "Which surface should I inspect?")
    XCTAssertEqual(model.impact, "Rebuild scope")
    XCTAssertEqual(model.defaultAssumption, "Desktop")
    XCTAssertFalse(model.multiSelect)
    XCTAssertFalse(model.isSecret)
    XCTAssertFalse(model.allowsFreeform)
    XCTAssertEqual(model.options.count, 2)

    let first = model.options[0]
    XCTAssertEqual(first.label, "Mobile")
    XCTAssertEqual(first.value, "mobile")
    XCTAssertEqual(first.description, "iOS and Android cards.")
    XCTAssertTrue(first.recommended)
    XCTAssertEqual(first.previewFormat, "markdown")
    XCTAssertEqual(first.preview, "## Mobile plan\n- iOS\n- Android")

    let second = model.options[1]
    XCTAssertEqual(second.label, "Desktop")
    XCTAssertEqual(second.value, "desktop")
    XCTAssertFalse(second.recommended)
    XCTAssertNil(second.preview)
  }

  func testPendingWorkQuestionOptionsPreserveExactValues() {
    let detail = """
    {
      "request": {
        "itemId": "approval-exact",
        "kind": "structured_question",
        "source": "droid",
        "questions": [
          {
            "id": "choice",
            "question": "Which exact option should Droid receive?",
            "options": [
              { "label": "  Yes  ", "value": " yes " },
              { "label": "Blank", "value": "   " }
            ]
          }
        ]
      }
    }
    """

    let model = pendingWorkQuestionFromApproval(
      description: "Which exact option should Droid receive?",
      detail: detail,
      itemId: "approval-exact"
    )

    guard let model else {
      return XCTFail("Expected exact-value pending question model.")
    }
    XCTAssertEqual(model.options.count, 1)
    XCTAssertEqual(model.options.first?.label, "Yes")
    XCTAssertEqual(model.options.first?.value, " yes ")
  }

  func testQuestionAnswerFilteringPreservesExactOptionValues() {
    let filtered = workFilteredQuestionAnswersForSubmit([
      "choice": .string(" yes "),
      "files": .strings([" one ", "   ", "two"]),
      "blank": .string("   ")
    ])

    XCTAssertEqual(filtered["choice"], .string(" yes "))
    XCTAssertEqual(filtered["files"], .strings([" one ", "two"]))
    XCTAssertNil(filtered["blank"])
  }

  func testPendingWorkQuestionParsesCodexNonBlockingSteering() {
    let detail = """
    {
      "request": {
        "kind": "structured_question",
        "source": "codex",
        "blocking": false,
        "questions": [
          { "id": "steer", "question": "Want a tighter plan?", "options": [{ "label": "Yes" }] }
        ]
      }
    }
    """
    let model = pendingWorkQuestionFromApproval(
      description: "Want a tighter plan?",
      detail: detail,
      itemId: "codex-steer-1"
    )
    guard let model else {
      return XCTFail("Expected non-blocking Codex steering question.")
    }
    XCTAssertEqual(model.blocking, false)
    XCTAssertEqual(model.providerHeaderVerb, "Codex has a question")
    XCTAssertFalse(WorkPendingInputItem.question(model).blocksComposer)
  }

  func testLegacyAskUserApprovalLeavesSourceForProviderFallback() {
    let detail = """
    {
      "tool": "askUser",
      "question": "Which follow-up should I run?",
      "options": [
        { "label": "Desktop", "value": "desktop" },
        { "label": "iOS", "value": "ios" }
      ]
    }
    """

    let model = pendingWorkQuestionFromApproval(
      description: "Which follow-up should I run?",
      detail: detail,
      itemId: "legacy-ask-user"
    )

    guard let model else {
      return XCTFail("Expected legacy askUser approval to become a pending question.")
    }
    XCTAssertNil(model.source)
    XCTAssertEqual(model.providerHeaderVerb(fallbackProvider: "claude"), "Claude asks")
  }

  func testPendingWorkPermissionFromApprovalReturnsCardForGenericTools() {
    let detail = """
    {
      "request": {
        "itemId": "perm-1",
        "kind": "permissions",
        "tool": "functions.GitHub",
        "description": "Allow GitHub MCP to list repos?"
      }
    }
    """
    let permission = pendingWorkPermissionFromApproval(
      description: "Allow GitHub MCP",
      detail: detail,
      itemId: "perm-1"
    )
    XCTAssertEqual(permission?.id, "perm-1")
    XCTAssertEqual(permission?.tool, "functions.GitHub")
  }

  func testPendingWorkPermissionFromApprovalSkipsAskUser() {
    let detail = """
    {
      "request": {
        "itemId": "perm-ask",
        "kind": "permissions",
        "tool": "ask_user",
        "description": "Allow ask_user"
      }
    }
    """
    let permission = pendingWorkPermissionFromApproval(
      description: "Allow ask_user",
      detail: detail,
      itemId: "perm-ask"
    )
    XCTAssertNil(permission)
  }

  func testPendingWorkQuestionFromAskUserToolCallParsesArgsPayload() {
    let argsText = """
    {
      "questions": [
        {
          "id": "focus",
          "question": "Which lane first?",
          "allowsFreeform": false,
          "options": [
            { "label": "Mobile", "value": "mobile", "recommended": true },
            { "label": "Desktop", "value": "desktop" }
          ]
        }
      ]
    }
    """
    let model = pendingWorkQuestionFromAskUserToolCall(argsText: argsText, itemId: "call-1")
    XCTAssertEqual(model?.questionId, "focus")
    XCTAssertEqual(model?.options.count, 2)
    XCTAssertEqual(model?.options.first?.recommended, true)
  }

  func testDerivePendingWorkInputsSurfacesAskUserRawToolCallAsQuestion() {
    let argsText = """
    {"questions":[{"id":"focus","question":"Pick one","options":[{"label":"A","value":"a"}]}]}
    """
    let transcript: [WorkChatEnvelope] = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:01.000Z",
        sequence: 1,
        event: .toolCall(tool: "ask_user", argsText: argsText, itemId: "call-ask", parentItemId: nil, turnId: "turn-1")
      ),
    ]
    let inputs = derivePendingWorkInputs(from: transcript)
    guard case .question(let model) = inputs.first else {
      return XCTFail("Expected ask_user raw tool_call to surface as a pending question.")
    }
    XCTAssertEqual(model.id, "call-ask")
    XCTAssertEqual(model.questionId, "focus")
    XCTAssertEqual(model.options.map(\.value), ["a"])

    // The generic tool card should be suppressed while the question is pending.
    let cards = buildWorkToolCards(from: transcript)
    XCTAssertTrue(cards.isEmpty)
  }

  /// The chat composer view is reused across session switches. Before this was
  /// guarded, switching chats with text still in the box left that text visible
  /// in the destination chat and autosaved it over the destination's own stored
  /// draft on the next keystroke — one tap from sending the wrong message into
  /// the wrong conversation.
  @MainActor
  func testComposerDraftDoesNotLeakAcrossSessionSwitch() {
    let keyA = WorkComposerDraftStore.chatKey(sessionId: "sess-A-\(UUID().uuidString)")
    let keyB = WorkComposerDraftStore.chatKey(sessionId: "sess-B-\(UUID().uuidString)")
    defer {
      WorkComposerDraftStore.clear(keyA)
      WorkComposerDraftStore.clear(keyB)
    }

    let state = WorkChatComposerDraftState()
    state.bind(persistenceKey: keyA)
    state.text = "half-written message for chat A"

    // Switch to a chat that has no draft of its own.
    state.bind(persistenceKey: keyB)
    XCTAssertEqual(state.text, "", "Chat A's text must not survive into chat B")
    XCTAssertEqual(
      WorkComposerDraftStore.load(keyA),
      "half-written message for chat A",
      "Switching away must flush the outgoing draft under its own key, not lose it"
    )

    // And switching back restores A's draft rather than B's empty box.
    state.bind(persistenceKey: keyA)
    XCTAssertEqual(state.text, "half-written message for chat A")
  }

  /// A remembered mode is only restorable when the chat's current provider can
  /// honor it — Codex has no interrupt channel, so an interrupt carried over
  /// from a Claude chat has to fall back to that provider's default rather than
  /// being sent and rejected by the host. Cursor stopped demonstrating this
  /// when it gained the inline channel, so the case is stated against Codex.
  func testRememberedSendModeFallsBackWhenProviderCannotHonorIt() {
    let codex = WorkActiveSendCapability.forProvider("codex")
    XCTAssertEqual(codex.modes, [.inline, .queue])
    XCTAssertFalse(codex.modes.contains(.interrupt))
    XCTAssertEqual(codex.defaultMode, .inline)

    // And the wire value for an unhonorable mode is always nil, so nothing the
    // fallback misses can still reach the host.
    XCTAssertNil(
      workChatAtomicSteerDispatchMode(deliveryMode: .interrupt, dispatchModes: codex.atomicDispatchModes)
    )
  }

  /// A question marked `isSecret` renders its freeform in a `SecureField`, and
  /// the resolved card refuses to echo the answer back. When such a question
  /// also carries options, the CHOSEN OPTION is the secret answer — persisting
  /// it to the App Group defaults (readable by the widget extension) leaks
  /// exactly what the SecureField exists to protect.
  func testSecretQuestionAnswersAreNeverPersisted() {
    let requestId = "secret-req-\(UUID().uuidString)"
    defer { WorkQuestionDraftStore.clear(requestId) }

    WorkQuestionDraftStore.save(
      WorkQuestionDraftStore.Snapshot(
        selections: ["public-q": ["keep-me"]],
        freeform: ["public-q": "visible answer"],
        sharedFreeform: "",
        page: 0
      ),
      for: requestId
    )

    let stored = WorkQuestionDraftStore.load(requestId)
    XCTAssertEqual(stored?.selections["public-q"], ["keep-me"], "Non-secret answers must round-trip")
    XCTAssertEqual(stored?.freeform["public-q"], "visible answer")

    // A pasted wall of text is clamped, so one paste can't inflate the shared
    // defaults store or stall every later keystroke's autosave rewrite.
    let huge = String(repeating: "x", count: 60_000)
    WorkQuestionDraftStore.save(
      WorkQuestionDraftStore.Snapshot(freeform: ["public-q": huge], sharedFreeform: huge),
      for: requestId
    )
    let clamped = WorkQuestionDraftStore.load(requestId)
    XCTAssertEqual(clamped?.freeform["public-q"]?.count, 20_000, "Freeform answers must be clamped")
    XCTAssertEqual(clamped?.sharedFreeform.count, 20_000, "Shared freeform must be clamped")

    // An all-empty snapshot removes the entry outright, so a card whose only
    // answers were secret leaves nothing behind at all.
    WorkQuestionDraftStore.save(WorkQuestionDraftStore.Snapshot(), for: requestId)
    XCTAssertNil(
      WorkQuestionDraftStore.load(requestId),
      "A snapshot with every secret answer filtered out must remove the entry, not store an empty husk"
    )
  }

  /// The host emits BOTH a `tool_call` for Claude's `AskUserQuestion` tool-use
  /// block AND a separate `approval_request` for the gate, under different item
  /// ids (the SDK tool-use id vs a fresh randomUUID). `derivePendingWorkInputs`
  /// dedupes by item id, so if `isAskUserToolName` matched the tool name the
  /// user would get two cards for one question — and the tool_call-derived one
  /// is unanswerable, because the host has no approval registered under that id
  /// and discards the response silently.
  func testClaudeAskUserQuestionYieldsExactlyOnePendingInput() {
    let argsText = """
    {"questions":[{"id":"approach","question":"Which approach?","options":[{"label":"A","value":"a"}]}]}
    """
    let detailText = """
    {"tool":"AskUserQuestion","source":"claude","request":{"kind":"structured_question","questions":[{"id":"approach","question":"Which approach?","options":[{"label":"A","value":"a"}]}]}}
    """
    let transcript: [WorkChatEnvelope] = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:01.000Z",
        sequence: 1,
        event: .toolCall(tool: "AskUserQuestion", argsText: argsText, itemId: "toolu_abc", parentItemId: nil, turnId: "turn-1")
      ),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:02.000Z",
        sequence: 2,
        event: .approvalRequest(
          description: "Which approach?",
          detail: detailText,
          itemId: "11111111-2222-3333-4444-555555555555",
          turnId: "turn-1"
        )
      ),
    ]

    let inputs = derivePendingWorkInputs(from: transcript)
    XCTAssertEqual(inputs.count, 1, "One AskUserQuestion must not produce two pending-input cards")
    guard case .question(let model) = inputs.first else {
      return XCTFail("Expected the approval_request to surface as the pending question.")
    }
    XCTAssertEqual(
      model.id,
      "11111111-2222-3333-4444-555555555555",
      "The card must come from the approval_request, whose itemId the host can actually resolve"
    )
    XCTAssertEqual(model.questionId, "approach")
  }

  func testDerivePendingWorkInputsSurfacesRequestUserInputRawToolCallAsQuestion() {
    let argsText = """
    {"questions":[{"id":"scope","question":"Pick scope","options":[{"label":"iOS","value":"ios"}]}]}
    """
    let transcript: [WorkChatEnvelope] = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-04-20T00:00:01.000Z",
        sequence: 1,
        event: .toolCall(tool: "mcp_ade_request_user_input", argsText: argsText, itemId: "call-request-input", parentItemId: nil, turnId: "turn-1")
      ),
    ]
    let inputs = derivePendingWorkInputs(from: transcript)
    guard case .question(let model) = inputs.first else {
      return XCTFail("Expected request_user_input tool_call to surface as a pending question.")
    }
    XCTAssertEqual(model.id, "call-request-input")
    XCTAssertEqual(model.questionId, "scope")
    XCTAssertEqual(model.options.map(\.value), ["ios"])

    let cards = buildWorkToolCards(from: transcript)
    XCTAssertTrue(cards.isEmpty)
  }

  func testPendingWorkQuestionFromApprovalPreservesAllQuestions() {
    let detail = """
    {
      "request": {
        "itemId": "approval-multi",
        "kind": "structured_question",
        "title": "Mobile App Testing Plan",
        "body": "Claude needs a few answers before it can continue.",
        "questions": [
          {
            "id": "test_focus",
            "header": "Test focus",
            "question": "What are you testing on the mobile app right now?",
            "allowsFreeform": true,
            "options": [
              {"label":"Chat / Messaging","value":"chat","description":"Testing the chat composer, message sending, or conversation flow"},
              {"label":"Lanes","value":"lanes","description":"Testing lane creation, branch management, or task flow"},
              {"label":"Sync / Connectivity","value":"sync","description":"Testing device sync, WebSocket connection, or host pairing"},
              {"label":"Something else","value":"other","description":"A different part of the app not listed above"}
            ]
          },
          {
            "id": "help_type",
            "header": "Help type",
            "question": "What kind of help do you need from me?",
            "allowsFreeform": true,
            "options": [
              {"label":"Fix a bug I found","value":"fix_bug","description":"I found an issue and want you to diagnose and fix it"},
              {"label":"Review the code","value":"review","description":"Walk me through how a specific feature is implemented"},
              {"label":"Add a feature","value":"add_feature","description":"I want to extend or improve something in the mobile app"},
              {"label":"Just exploring","value":"explore","description":"No specific task yet — I'll share more as I test"}
            ]
          }
        ]
      }
    }
    """

    guard let model = pendingWorkQuestionFromApproval(
      description: "Mobile App Testing Plan",
      detail: detail,
      itemId: "approval-multi"
    ) else {
      return XCTFail("Expected a populated pending question model for a 2-question payload.")
    }
    XCTAssertEqual(model.id, "approval-multi")
    XCTAssertEqual(model.title, "Mobile App Testing Plan")
    XCTAssertEqual(model.questions.count, 2)
    XCTAssertEqual(model.questions[0].questionId, "test_focus")
    XCTAssertEqual(model.questions[0].header, "Test focus")
    XCTAssertEqual(model.questions[0].options.count, 4)
    XCTAssertEqual(model.questions[0].options.map(\.value), ["chat", "lanes", "sync", "other"])
    XCTAssertEqual(model.questions[1].questionId, "help_type")
    XCTAssertEqual(model.questions[1].header, "Help type")
    XCTAssertEqual(model.questions[1].options.count, 4)
    XCTAssertEqual(model.questions[1].options.map(\.value), ["fix_bug", "review", "add_feature", "explore"])
  }

  func testPendingWorkQuestionFromAskUserToolCallPreservesAllQuestions() {
    let argsText = """
    {
      "questions": [
        {"id": "a", "question": "First?", "options": [{"label":"Yes","value":"yes"}]},
        {"id": "b", "question": "Second?", "options": [{"label":"No","value":"no"}]}
      ]
    }
    """
    guard let model = pendingWorkQuestionFromAskUserToolCall(argsText: argsText, itemId: "call-two") else {
      return XCTFail("Expected a populated pending question model for multi-question args.")
    }
    XCTAssertEqual(model.questions.count, 2)
    XCTAssertEqual(model.questions[0].questionId, "a")
    XCTAssertEqual(model.questions[1].questionId, "b")
  }

  func testFileChangeApprovalDerivesAsApprovalPendingInput() {
    // Codex file-change approval: request.kind == "approval", no options. It must
    // derive as a `.approval` pending input so the composer-pinned badge renders.
    let detail = """
    {"grantRoot":null,"reason":null,"request":{"requestId":"3","itemId":"call_abc","source":"codex","kind":"approval","description":"Approve file changes","questions":[],"allowsFreeform":false,"blocking":true}}
    """
    let transcript: [WorkChatEnvelope] = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-07-02T20:14:18.125Z",
        sequence: 1,
        event: .approvalRequest(description: "Approve file changes", detail: detail, itemId: "call_abc", turnId: "t-1")
      ),
    ]
    let pendingInputs = derivePendingWorkInputs(from: transcript)
    guard case .approval(let approval)? = pendingInputs.first else {
      return XCTFail("Expected a .approval pending input for the file-change gate.")
    }
    XCTAssertEqual(approval.id, "call_abc")
    XCTAssertEqual(approval.description, "Approve file changes")
  }

  func testPendingModelSelectionDecodesAgentBriefingWithoutSuggestedRoute() {
    let detail = """
    {
      "request": {
        "itemId": "model-1",
        "kind": "model_selection",
        "description": "Choose a worker model.",
        "providerMetadata": {
          "role": "worker",
          "tag": "web-ui",
          "workDescription": "Build the agent roster.",
          "filesHint": ["TaskPanel.tsx", "TaskCard.tsx"],
          "dependsOn": ["planning-rounds", "model-routing"],
          "suggested": {
            "provider": "codex",
            "modelId": "gpt-5.4",
            "reasoningEffort": "high",
            "fastMode": true
          },
          "availableModels": ["gpt-5.4", "claude-sonnet-5"]
        }
      }
    }
    """

    guard let model = pendingWorkModelSelectionFromApproval(
      description: "Fallback description",
      detail: detail,
      itemId: "model-1"
    ) else {
      return XCTFail("Expected a model-selection pending input.")
    }

    XCTAssertEqual(model.title, "Pick a model for the \"web-ui\" worker")
    XCTAssertEqual(model.workDescription, "Build the agent roster.")
    XCTAssertEqual(model.filesHint, ["TaskPanel.tsx", "TaskCard.tsx"])
    XCTAssertEqual(model.dependsOn, ["planning-rounds", "model-routing"])
    XCTAssertEqual(model.availableModelIds, ["gpt-5.4", "claude-sonnet-5"])
    XCTAssertFalse(
      Mirror(reflecting: model).children.contains { $0.label == "suggested" },
      "Mobile model-selection gates should not carry a suggested route."
    )
  }

  // MARK: - LinearConnectionStatus contract parity

  func testLinearConnectionStatusDecodesNewOrganizationFields() throws {
    let json = """
    {
      "connected": true,
      "viewerId": "vw_1",
      "viewerName": "Ada",
      "organizationId": "org_1",
      "organizationName": "Acme",
      "organizationUrlKey": "acme",
      "organizationLogoUrl": "https://example.invalid/logo.png",
      "projectCount": 3,
      "checkedAt": "2026-05-10T00:00:00Z",
      "authMode": "oauth"
    }
    """.data(using: .utf8)!

    let status = try JSONDecoder().decode(LinearConnectionStatus.self, from: json)

    XCTAssertTrue(status.connected)
    XCTAssertEqual(status.viewerName, "Ada")
    XCTAssertEqual(status.organizationId, "org_1")
    XCTAssertEqual(status.organizationName, "Acme")
    XCTAssertEqual(status.organizationUrlKey, "acme")
    XCTAssertEqual(status.organizationLogoUrl, "https://example.invalid/logo.png")
  }

  /// Older hosts won't return the organization fields. The mirror must still
  /// decode without throwing, leaving them nil.
  func testLinearConnectionStatusDecodesWithoutOrganizationFields() throws {
    let json = """
    {
      "connected": false,
      "checkedAt": null
    }
    """.data(using: .utf8)!

    let status = try JSONDecoder().decode(LinearConnectionStatus.self, from: json)

    XCTAssertFalse(status.connected)
    XCTAssertNil(status.organizationId)
    XCTAssertNil(status.organizationName)
    XCTAssertNil(status.organizationUrlKey)
    XCTAssertNil(status.organizationLogoUrl)
  }

  // MARK: - Spawn lineage session fields forward-compat

  func testAgentChatSessionSummaryDecodesSpawnLineageFields() throws {
    let json = """
    {
      "sessionId": "sess-orch-1",
      "laneId": "lane-1",
      "provider": "claude",
      "model": "claude-sonnet-5",
      "status": "running",
      "startedAt": "2026-05-25T00:00:00.000Z",
      "lastActivityAt": "2026-05-25T00:01:00.000Z",
      "orchestrationParentSessionId": "sess-lead-1",
      "spawnKind": "subagent"
    }
    """.data(using: .utf8)!
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: json)
    XCTAssertEqual(summary.orchestrationParentSessionId, "sess-lead-1")
    XCTAssertEqual(summary.spawnKind, .subagent)
  }

  func testAgentChatSessionSummaryDecodesWithoutSpawnLineageFields() throws {
    let json = """
    {
      "sessionId": "sess-plain-1",
      "laneId": "lane-1",
      "provider": "codex",
      "model": "gpt-5.4",
      "status": "completed",
      "startedAt": "2026-05-25T00:00:00.000Z",
      "lastActivityAt": "2026-05-25T00:05:00.000Z"
    }
    """.data(using: .utf8)!
    let summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: json)
    XCTAssertNil(summary.orchestrationParentSessionId)
    XCTAssertNil(summary.spawnKind)
  }

  // MARK: - CTO lineage on a Work row

  /// `parentIdentityKey` is the host's answer to "who spawned this", and the
  /// phone cannot compute it: the CTO parent it names is an identity session,
  /// filtered out of every roster the phone holds. So it has to survive the
  /// wire, and the row has to read it rather than infer one.
  func testTerminalSessionSummaryDecodesParentIdentityKey() throws {
    let json = """
    {
      "id": "term-cto-child",
      "laneId": "lane-1",
      "laneName": "Feature",
      "tracked": true,
      "pinned": false,
      "title": "Investigate the flake",
      "status": "running",
      "startedAt": "2026-09-12T00:00:00.000Z",
      "transcriptPath": "/tmp/transcript.jsonl",
      "runtimeState": "running",
      "parentIdentityKey": "cto"
    }
    """.data(using: .utf8)!
    let session = try JSONDecoder().decode(TerminalSessionSummary.self, from: json)
    XCTAssertEqual(session.parentIdentityKey, "cto")
    XCTAssertTrue(session.isCtoChild)
  }

  func testTerminalSessionSummaryDecodesCursorRuntimeOverLeftoverCloudAgentId() throws {
    let json = """
    {
      "id": "term-cursor-local",
      "laneId": "lane-1",
      "laneName": "Feature",
      "tracked": true,
      "pinned": false,
      "title": "Cursor chat",
      "status": "running",
      "startedAt": "2026-09-17T00:00:00.000Z",
      "transcriptPath": "/tmp/transcript.jsonl",
      "runtimeState": "running",
      "cursorCloudAgentId": "cloud-agent-1",
      "cursorRuntime": "local"
    }
    """.data(using: .utf8)!
    let session = try JSONDecoder().decode(TerminalSessionSummary.self, from: json)
    XCTAssertEqual(session.cursorCloudAgentId, "cloud-agent-1")
    XCTAssertEqual(session.cursorRuntime, "local")
    XCTAssertFalse(workChatCursorSessionRunsInCloud(
      provider: "cursor",
      cursorRuntime: session.cursorRuntime,
      cursorCloudAgentId: session.cursorCloudAgentId
    ))
  }

  /// Absent is the no-op value, and it is by far the common case: an older host
  /// omits the field, and so does every chat with no parent or an ordinary chat
  /// parent. None of them may wear the chip.
  func testTerminalSessionSummaryWithoutParentIdentityKeyIsNotACtoChild() throws {
    let json = """
    {
      "id": "term-plain",
      "laneId": "lane-1",
      "laneName": "Feature",
      "tracked": true,
      "pinned": false,
      "title": "Ordinary chat",
      "status": "running",
      "startedAt": "2026-09-12T00:00:00.000Z",
      "transcriptPath": "/tmp/transcript.jsonl",
      "runtimeState": "running"
    }
    """.data(using: .utf8)!
    let session = try JSONDecoder().decode(TerminalSessionSummary.self, from: json)
    XCTAssertNil(session.parentIdentityKey)
    XCTAssertFalse(session.isCtoChild)
  }

  /// A future identity that is not the CTO must not borrow the CTO's chip.
  func testOtherParentIdentityKeysAreNotTreatedAsTheCto() {
    var session = TerminalSessionSummary(
      id: "term-other",
      laneId: "lane-1",
      laneName: "Feature",
      tracked: true,
      pinned: false,
      title: "Child",
      status: "running",
      startedAt: "2026-09-12T00:00:00.000Z",
      transcriptPath: "/tmp/transcript.jsonl",
      runtimeState: "running"
    )
    session.parentIdentityKey = "reviewer"
    XCTAssertFalse(session.isCtoChild)
  }

  func testAgentChatSessionDecodesSpawnLineageFields() throws {
    let json = """
    {
      "sessionId": "sess-full-spawn",
      "laneId": "lane-2",
      "provider": "claude",
      "model": "claude-sonnet-5",
      "status": "running",
      "createdAt": "2026-05-25T00:00:00.000Z",
      "lastActivityAt": "2026-05-25T00:02:00.000Z",
      "spawnKind": "none"
    }
    """.data(using: .utf8)!
    let session = try JSONDecoder().decode(AgentChatSession.self, from: json)
    XCTAssertEqual(session.spawnKind, .legacyUntyped)
    XCTAssertNil(session.orchestrationParentSessionId)
  }

  func testRoleTransitionActionsAreHiddenWhenSpawnKindUpdateIsUnsupported() {
    XCTAssertFalse(
      workCanDemoteChatToPeer(
        isChat: true,
        spawnKind: .subagent,
        parentSessionId: "parent-1",
        hostSupportsSpawnKindUpdate: false
      )
    )
    XCTAssertFalse(
      workCanPromoteChatToSubagent(
        isChat: true,
        spawnKind: .peer,
        parentSessionId: "parent-1",
        hostSupportsSpawnKindUpdate: false
      )
    )
    XCTAssertTrue(
      workCanDemoteChatToPeer(
        isChat: true,
        spawnKind: .subagent,
        parentSessionId: "parent-1",
        hostSupportsSpawnKindUpdate: true
      )
    )
    XCTAssertTrue(
      workCanPromoteChatToSubagent(
        isChat: true,
        spawnKind: .peer,
        parentSessionId: "parent-1",
        hostSupportsSpawnKindUpdate: true
      )
    )
  }

}

/// Thread-safe first-error capture used by concurrency tests that run work on
/// multiple queues and assert outside the queues.
private final class ManagedAtomicErrorBox {
  private let lock = NSLock()
  private var stored: Error?

  func store(_ error: Error) {
    lock.lock()
    defer { lock.unlock() }
    if stored == nil {
      stored = error
    }
  }

  var value: Error? {
    lock.lock()
    defer { lock.unlock() }
    return stored
  }
}

private func XCTAssertThrowsErrorAsync<T>(
  _ expression: @autoclosure () async throws -> T,
  _ errorHandler: (Error) -> Void,
  file: StaticString = #filePath,
  line: UInt = #line
) async {
  do {
    _ = try await expression()
    XCTFail("Expected expression to throw an error", file: file, line: line)
  } catch {
    errorHandler(error)
  }
}

// MARK: - Roster delta apply (resync correctness)

final class RosterDeltaTests: XCTestCase {
  private func project(_ id: String, running: Int = 0) -> RemoteRosterProject {
    RemoteRosterProject(
      projectId: id,
      rootPath: "/p/\(id)",
      displayName: id.capitalized,
      iconDataUrl: nil,
      lastOpenedAt: nil,
      booted: false,
      runningCount: running,
      attentionCount: 0,
      lanes: [],
      chats: []
    )
  }

  func testRosterDeltaNeedsSnapshotWithoutBaseline() {
    let delta = RemoteRosterDeltaPayload(seq: 5, changed: [project("a")], removed: nil)
    XCTAssertEqual(rosterApplyDelta(current: [], currentSeq: nil, delta: delta), .needsSnapshot)
  }

  func testRosterDeltaDropsOldOrDuplicateSeq() {
    let delta = RemoteRosterDeltaPayload(seq: 3, changed: [project("a")], removed: nil)
    XCTAssertEqual(rosterApplyDelta(current: [project("a")], currentSeq: 3, delta: delta), .dropped)
    XCTAssertEqual(rosterApplyDelta(current: [project("a")], currentSeq: 4, delta: delta), .dropped)
  }

  func testRosterDeltaRequestsSnapshotOnSeqGap() {
    let delta = RemoteRosterDeltaPayload(seq: 6, changed: [project("a")], removed: nil)
    XCTAssertEqual(rosterApplyDelta(current: [project("a")], currentSeq: 4, delta: delta), .needsSnapshot)
  }

  func testRosterDeltaUpsertsChangedAndAdvancesSeq() {
    let current = [project("a", running: 0), project("b")]
    let delta = RemoteRosterDeltaPayload(seq: 5, changed: [project("a", running: 2)], removed: nil)
    guard case let .applied(projects, seq) = rosterApplyDelta(current: current, currentSeq: 4, delta: delta) else {
      return XCTFail("expected applied")
    }
    XCTAssertEqual(seq, 5)
    XCTAssertEqual(projects.first { $0.projectId == "a" }?.runningCount, 2)
    XCTAssertEqual(projects.count, 2)
  }

  func testRosterDeltaToleratesDuplicateCurrentProjectIds() {
    let current = [project("a", running: 0), project("a", running: 1), project("b")]
    let delta = RemoteRosterDeltaPayload(seq: 5, changed: [project("a", running: 2)], removed: nil)
    guard case let .applied(projects, seq) = rosterApplyDelta(current: current, currentSeq: 4, delta: delta) else {
      return XCTFail("expected applied")
    }

    XCTAssertEqual(seq, 5)
    XCTAssertEqual(projects.map(\.projectId).sorted(), ["a", "b"])
    XCTAssertEqual(projects.first { $0.projectId == "a" }?.runningCount, 2)
  }

  func testRosterDeltaRemovesProjects() {
    let current = [project("a"), project("b")]
    let delta = RemoteRosterDeltaPayload(seq: 5, changed: nil, removed: ["b"])
    guard case let .applied(projects, _) = rosterApplyDelta(current: current, currentSeq: 4, delta: delta) else {
      return XCTFail("expected applied")
    }
    XCTAssertEqual(projects.map(\.projectId).sorted(), ["a"])
  }

  func testRosterLifecyclePayloadBuildsSettledAndAttentionCanonicalStates() throws {
    let now = ISO8601DateFormatter().date(from: "2026-07-23T10:05:00Z")!
    let settledData = Data("""
      {
        "id": "chat-settled",
        "laneId": "lane-1",
        "toolType": "codex-chat",
        "status": "ended",
        "lastActivityAt": "2026-07-23T10:00:00.000Z",
        "settledAt": "2026-07-23T10:00:00.000Z",
        "statusNote": "Shipped the lifecycle mirror"
      }
      """.utf8)
    let settled = try JSONDecoder().decode(RemoteRosterChat.self, from: settledData)
    let settledSession = settled.asTerminalSessionSummary(laneName: "Feature")

    XCTAssertEqual(settledSession.settledAt, "2026-07-23T10:00:00.000Z")
    XCTAssertEqual(settledSession.statusNote, "Shipped the lifecycle mirror")
    XCTAssertEqual(workCanonicalSessionState(session: settledSession, summary: nil, now: now).phase, .settled)
    XCTAssertEqual(
      workSessionGroups(
        organization: .byStatus,
        sessions: [settledSession],
        chatSummaries: [:],
        archivedSessionIds: [],
        orderedLanes: [],
        now: now
      ).map(\.id),
      [workSettledSectionId]
    )

    var activeSettledSession = settledSession
    activeSettledSession.status = "running"
    activeSettledSession.runtimeState = "running"
    XCTAssertEqual(workCanonicalSessionState(session: activeSettledSession, summary: nil, now: now).phase, .running)
    activeSettledSession.runtimeState = "idle"
    XCTAssertEqual(workCanonicalSessionState(session: activeSettledSession, summary: nil, now: now).phase, .settled)

    let attentionData = Data("""
      {
        "id": "chat-attention",
        "laneId": "lane-1",
        "toolType": "claude-chat",
        "status": "awaiting",
        "awaitingInput": true,
        "settledAt": "2026-07-23T09:00:00.000Z",
        "attentionRequestedAt": "2026-07-23T10:01:00.000Z",
        "attentionMessage": "Choose the release target",
        "lastTurnFailedAt": "2026-07-23T09:30:00.000Z"
      }
      """.utf8)
    let attention = try JSONDecoder().decode(RemoteRosterChat.self, from: attentionData)
    let attentionSession = attention.asTerminalSessionSummary(laneName: "Feature")

    XCTAssertEqual(attentionSession.attentionMessage, "Choose the release target")
    XCTAssertEqual(attentionSession.lastTurnFailedAt, "2026-07-23T09:30:00.000Z")
    XCTAssertEqual(workCanonicalSessionState(session: attentionSession, summary: nil, now: now).phase, .needsYou)
  }

  func testRosterCleanExitAndLegacyPayloadRemainCompatible() throws {
    let cleanExitData = Data("""
      {
        "id": "cli-clean",
        "laneId": "lane-1",
        "toolType": "codex",
        "status": "ended",
        "exitCode": 0
      }
      """.utf8)
    let cleanExit = try JSONDecoder().decode(RemoteRosterChat.self, from: cleanExitData)
    XCTAssertEqual(cleanExit.exitCode, 0)
    // Process completion is not a lifecycle declaration: settle is declared-only
    // (`settledAt`), so a clean exit with no declaration rests at `.ended`.
    XCTAssertEqual(
      workCanonicalSessionState(
        session: cleanExit.asTerminalSessionSummary(laneName: "Feature"),
        summary: nil
      ).phase,
      .ended
    )

    let legacyData = Data("""
      {
        "id": "legacy-chat",
        "laneId": "lane-1",
        "toolType": "codex-chat",
        "status": "idle"
      }
      """.utf8)
    let legacy = try JSONDecoder().decode(RemoteRosterChat.self, from: legacyData)
    XCTAssertNil(legacy.settledAt)
    XCTAssertNil(legacy.statusNote)
    XCTAssertNil(legacy.attentionRequestedAt)
    XCTAssertNil(legacy.attentionMessage)
    XCTAssertNil(legacy.lastTurnFailedAt)
    XCTAssertNil(legacy.exitCode)
  }
}

// MARK: - Roster attention scoping + brain host_unavailable handling

final class RosterAttentionAndHostAvailabilityTests: XCTestCase {

  private func session(
    id: String = "s-1",
    toolType: String?,
    status: String,
    runtimeState: String,
    chatSessionId: String? = nil
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: id,
      laneId: "lane-1",
      laneName: "feature/work",
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: toolType,
      title: "Session",
      status: status,
      startedAt: "2026-03-25T00:00:00.000Z",
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil,
      chatSessionId: chatSessionId
    )
  }

  private func hostUnavailableError() -> NSError {
    NSError(
      domain: "ADE",
      code: 17,
      userInfo: [
        NSLocalizedDescriptionKey: "This machine's project sync host is not running yet.",
        "ADEErrorCode": "host_unavailable",
      ]
    )
  }

  // The brain ingress answers `host_unavailable` while the project host is
  // restarting — transient, so it must queue like a timeout, never be deleted
  // like an application rejection.
  func testHostUnavailableErrorIsRetryableAndQueueable() {
    XCTAssertTrue(isSyncHostUnavailableError(hostUnavailableError()))
    XCTAssertFalse(isRemoteCommandApplicationError(hostUnavailableError()))
    XCTAssertFalse(
      isSyncHostUnavailableError(NSError(
        domain: "ADE",
        code: 17,
        userInfo: ["ADEErrorCode": "command_failed"]
      ))
    )

    XCTAssertTrue(
      syncShouldQueueCommandAfterSendFailure(
        error: hostUnavailableError(),
        canSendLiveRequests: true,
        queueable: true
      )
    )
    XCTAssertFalse(
      syncShouldQueueCommandAfterSendFailure(
        error: hostUnavailableError(),
        canSendLiveRequests: true,
        queueable: false
      )
    )
  }

}

@MainActor
final class TerminalMessageDraftTests: XCTestCase {
  /// A resend of the same text after a lost answer keeps its id, so the host
  /// types the message once; changed text is a new message with a new id, and
  /// so is the same words typed again or already held by the host.
  func testResendKeepsItsIdAndChangedTextGetsANewOne() {
    let draft = TerminalMessageDraft()

    let firstId = draft.clientMessageId(for: "run the tests")
    XCTAssertEqual(draft.clientMessageId(for: "run the tests"), firstId)

    // The same words, typed again while the answer is out, are a new message.
    draft.text = "run the tests"
    XCTAssertNotEqual(draft.clientMessageId(for: "run the tests"), firstId)
    XCTAssertNotEqual(draft.clientMessageId(for: "run the tests twice"), firstId)

    // Once the host has it, the same words are a new message again.
    draft.markSent(notice: nil)
    XCTAssertNotEqual(draft.clientMessageId(for: "run the tests twice"), firstId)
  }

  /// An answer must not wipe a draft the user changed while the send was out,
  /// including when the new text reads exactly the same.
  func testAnAnswerKeepsADraftEditedWhileItWasOut() {
    let draft = TerminalMessageDraft()
    draft.text = "yes"
    _ = draft.clientMessageId(for: "yes")

    // Replaced with the same words while the answer is out: still a draft.
    draft.text = ""
    draft.text = "yes"
    draft.markSent(notice: nil)
    XCTAssertEqual(draft.text, "yes")

    // A draft nobody touched is cleared, and the answer's notice is shown.
    let untouched = TerminalMessageDraft()
    untouched.text = "yes"
    _ = untouched.clientMessageId(for: "yes")
    untouched.markSent(notice: "Queued.")
    XCTAssertEqual(untouched.text, "")
    XCTAssertEqual(untouched.notice, "Queued.")
  }
}

// MARK: - Hub chat activation outcome

/// The hub chat cover used to leave `mode` on `.deciding` forever whenever
/// `openProjectForHubChat` failed (it reports via `lastError`, it does not
/// throw), stranding the user on an indefinite "Opening …" spinner. Every
/// outcome must now resolve to something renderable, with a Retry affordance on
/// the failures.
final class HubChatActivationOutcomeTests: XCTestCase {

  func testActivatedWhenProjectBecomesActive() {
    let outcome = hubChatActivationOutcome(
      projectName: "ADE",
      isActiveProject: true,
      lastError: nil,
      timedOut: false
    )
    XCTAssertEqual(outcome, .activated)
  }

  func testNonActiveHubChatAlwaysActivatesItsProject() {
    XCTAssertTrue(hubChatRequiresProjectActivation(isActiveProject: false))
    XCTAssertFalse(hubChatRequiresProjectActivation(isActiveProject: true))
  }

  func testForeignChatDropsCrossProjectScopeOnceTheOwnerIsActive() {
    let context = WorkChatCrossProjectContext(
      projectId: "p-ade",
      projectRootPath: "/tmp/ADE",
      displayName: "ADE"
    )
    XCTAssertTrue(
      hubChatIsForeignProject(
        context: context,
        ownerIsActive: false
      )
    )
    XCTAssertFalse(
      hubChatIsForeignProject(
        context: context,
        ownerIsActive: true
      )
    )
    XCTAssertNil(
      hubChatCrossProjectContext(
        project: MobileProjectSummary(
          id: "p-ade",
          displayName: "ADE",
          laneCount: 1,
          isAvailable: true,
          isCached: true
        ),
        isActiveProject: true
      )
    )
  }

  func testForeignChatWaitsWhenHostCannotScopeSubscribe() {
    XCTAssertTrue(
      hubChatCanPaintFromRosterStub(
        hasChatStub: true,
        ownerIsActive: false,
        supportsCrossProjectChat: true
      )
    )
    XCTAssertTrue(
      hubChatCanPaintFromRosterStub(
        hasChatStub: true,
        ownerIsActive: true,
        supportsCrossProjectChat: false
      )
    )
    XCTAssertFalse(
      hubChatCanPaintFromRosterStub(
        hasChatStub: true,
        ownerIsActive: false,
        supportsCrossProjectChat: false
      )
    )
    XCTAssertFalse(
      hubChatCanPaintFromRosterStub(
        hasChatStub: false,
        ownerIsActive: false,
        supportsCrossProjectChat: true
      )
    )
  }

  func testActivationRebindStopsOnceTheDestinationIsGone() {
    XCTAssertTrue(
      hubChatShouldContinueActivationRebind(destinationVisible: true, taskCancelled: false)
    )
    XCTAssertFalse(
      hubChatShouldContinueActivationRebind(destinationVisible: false, taskCancelled: false)
    )
    XCTAssertFalse(
      hubChatShouldContinueActivationRebind(destinationVisible: true, taskCancelled: true)
    )
  }

  func testActivationRollbackRestoresForeignScope() {
    XCTAssertEqual(
      hubChatActivationScopeTransition(wasForeign: true, isForeign: false),
      .rebindToActive
    )
    XCTAssertEqual(
      hubChatActivationScopeTransition(wasForeign: false, isForeign: true),
      .restoreForeign
    )
    XCTAssertEqual(
      hubChatActivationScopeTransition(wasForeign: true, isForeign: true),
      .none
    )
  }

  func testActiveCliRowLeavesDecidingWithoutWaiting() {
    XCTAssertTrue(
      hubChatLeavesDecidingWithoutActivationWait(
        canPaintFromStub: false,
        requiresActivation: false
      )
    )
    XCTAssertFalse(
      hubChatLeavesDecidingWithoutActivationWait(
        canPaintFromStub: false,
        requiresActivation: true
      )
    )
  }

  func testStaleActivationAttemptDoesNotApply() {
    XCTAssertTrue(hubChatActivationAttemptIsCurrent(started: 2, current: 2))
    XCTAssertFalse(hubChatActivationAttemptIsCurrent(started: 2, current: 3))
  }

}

/// Launch normally lands on the hub. The one exception is a session iOS ended
/// for us: the relaunch is indistinguishable from a foreground, so bouncing the
/// user to the hub reads as losing their place.

/// Each initial-hydration leg owns an independent domain status. A single
/// failure must leave the other cached/ready surfaces renderable and give the
/// failed surface an explicit Retry notice instead of a blank root.

// MARK: - Transcript self-sizing

/// A transcript row whose SwiftUI content changes height on its own (an
/// attachment thumbnail landing, a badge appearing) without a new row
/// revision. The height cache must not answer that re-size with the height it
/// measured before, or the row draws over its neighbour — the overlap the
/// owner saw when the keyboard came up.

/// Runs once for the whole test bundle (`NSPrincipalClass`). Before each
/// test it clears the saved choices that decide whether the focused computer's
/// work is listed. Many tests end with `disconnect()`, which saves a user
/// pause; a later test in any order would then see an unlisted computer and
/// no rows.
@objc(ADETestDefaultsObserver)
final class ADETestDefaultsObserver: NSObject, XCTestObservation {

  override init() {
    super.init()
    XCTestObservationCenter.shared.addTestObserver(self)
  }

}

/// A lane moved off ADE Cloud deletes its computer and saved chats only when
/// the batch record proves everything arrived. Each case goes through the
/// record's decoding, as the brain's answer does, then the check; a record
/// the phone can't read never allows a delete.
final class LaneMoveComputerDeleteGateTests: XCTestCase {
  private let lane = #"{"id":"l1","kind":"lane","state":"continued","destinationLaneId":"lane-dest"}"#
  private let chat = #"{"id":"c1","kind":"chat","state":"continued","sourceSessionId":"s1","destinationSessionId":"chat-dest"}"#

  private func allowsDelete(state: String, items: [String]) -> Bool {
    let json = #"{"batchId":"b1","state":"\#(state)","machineKey":"studio","machineName":"Mac Studio","items":[\#(items.joined(separator: ","))]}"#
    guard let record = try? JSONDecoder().decode(LaneMoveBatchRecord.self, from: Data(json.utf8)) else { return false }
    return laneMoveBatchAllowsComputerDelete(record)
  }

  func testDeleteOnlyWhenEverythingArrived() {
    let cases: [(name: String, state: String, items: [String], allowed: Bool)] = [
      ("completed, all continued", "completed", [lane, chat], true),
      ("partial", "partial", [lane, chat], false),
      ("cancelled", "cancelled", [lane, chat], false),
      ("still running", "running", [lane, chat], false),
      ("chat continued without its new chat", "completed",
       [lane, #"{"id":"c1","kind":"chat","state":"continued","sourceSessionId":"s1","destinationSessionId":null}"#], false),
      ("lane continued without its new lane", "completed",
       [#"{"id":"l1","kind":"lane","state":"continued","destinationLaneId":" "}"#, chat], false),
      ("no lane item", "completed", [chat], false),
      ("no items", "completed", [], false),
      ("an item unknown", "completed",
       [lane, chat, #"{"id":"c2","kind":"chat","state":"unknown","sourceSessionId":"s2","destinationSessionId":"chat-dest-2"}"#], false),
      ("an item of a kind the phone does not know", "completed",
       [lane, chat, #"{"id":"x1","kind":"files","state":"continued"}"#], false),
      // Dropping an unreadable item would leave the rest looking complete.
      ("an item the phone can't read", "completed", [lane, chat, #"{"id":"c2","kind":"chat"}"#], false),
    ]
    for entry in cases {
      XCTAssertEqual(allowsDelete(state: entry.state, items: entry.items), entry.allowed, entry.name)
    }
  }
}

final class ADEImageCacheContractTests: XCTestCase {
  func testStoreInvalidatesDecodedImageWhenReplacementBytesAreUndecodable() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ADEImageCacheContractTests-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let cache = ADEImageCache(cacheDirectory: dir)
    let key = "repo/file/preview.png"
    let validPng = try XCTUnwrap(
      Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
    )

    cache.store(validPng, for: key)
    XCTAssertNotNil(cache.cachedImage(for: key), "valid image bytes should decode and cache")

    cache.store(Data("corrupted-replacement".utf8), for: key)
    XCTAssertNil(
      cache.cachedImage(for: key),
      "undecodable replacement bytes must evict stale decoded pixels for the same key"
    )

    cache.store(validPng, for: key)
    XCTAssertNotNil(cache.cachedImage(for: key))
    cache.removeAll()
    XCTAssertNil(cache.cachedImage(for: key), "removeAll must clear both decoded and raw caches")
  }
}
