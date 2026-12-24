import XCTest
@testable import ADE

final class ActivityContractDecodingTests: XCTestCase {
    func testUnknownPhaseDropsOnlyThatItemAndIgnoresUnknownTopLevelFields() throws {
        let data = Data(#"""
        {
          "contractVersion": 1,
          "revision": 42,
          "generatedAt": "2026-08-01T12:00:00Z",
          "itemsTruncated": true,
          "futureTopLevel": { "enabled": true },
          "items": [
            {
              "contractVersion": 1,
              "id": "known-item",
              "revision": 4,
              "fingerprint": "known-fingerprint",
              "kind": "agent",
              "eventKind": "agent_running",
              "phase": "running",
              "machine": {
                "machineKey": "machine:one",
                "name": "Studio",
                "online": true
              },
              "project": {
                "projectId": "project:one",
                "name": "ADE"
              },
              "title": "Known run",
              "preview": "Working",
              "privacyPreview": "Agent activity",
              "destination": {
                "kind": "session",
                "sessionId": "session-known"
              },
              "actions": [],
              "occurredAt": "2026-08-01T11:59:00Z",
              "updatedAt": "2026-08-01T12:00:00Z"
            },
            {
              "contractVersion": 1,
              "id": "future-item",
              "revision": 5,
              "fingerprint": "future-fingerprint",
              "kind": "agent",
              "eventKind": "agent_running",
              "phase": "future_phase",
              "machine": {
                "machineKey": "machine:one",
                "name": "Studio",
                "online": true
              },
              "project": {
                "projectId": "project:one",
                "name": "ADE"
              },
              "title": "Future run",
              "preview": "Doing something new",
              "privacyPreview": "Agent activity",
              "destination": {
                "kind": "session",
                "sessionId": "session-future"
              },
              "actions": [],
              "occurredAt": "2026-08-01T11:59:30Z",
              "updatedAt": "2026-08-01T12:00:00Z"
            }
          ]
        }
        """#.utf8)

        let snapshot = try XCTUnwrap(ADESharedContainer.decodeAttentionSnapshot(from: data))

        XCTAssertEqual(snapshot.revision, 42)
        XCTAssertEqual(snapshot.items.map(\.id), ["known-item"])
        XCTAssertEqual(snapshot.itemsTruncated, true)
    }

    func testUnknownEnumValuesDecodeAndReencodeTheirRawValues() throws {
        try assertUnknownRoundTrip(
            AccountAttentionItemKind.self,
            rawValue: "future_item",
            expected: .unrecognized("future_item")
        )
        try assertUnknownRoundTrip(
            AccountAttentionPhase.self,
            rawValue: "future_phase",
            expected: .unrecognized("future_phase")
        )
        try assertUnknownRoundTrip(
            AccountAttentionEventKind.self,
            rawValue: "future_event",
            expected: .unrecognized("future_event")
        )
        try assertUnknownRoundTrip(
            AccountAttentionActionKind.self,
            rawValue: "future_action",
            expected: .unrecognized("future_action")
        )
    }

    func testMalformedItemDropsWithoutInvalidatingSnapshot() throws {
        let data = Data(#"""
        {
          "contractVersion": 1,
          "revision": 2,
          "generatedAt": "2026-08-01T12:00:00Z",
          "items": [
            {
              "contractVersion": 1,
              "id": "survivor",
              "revision": 1,
              "fingerprint": "survivor-fingerprint",
              "kind": "agent",
              "eventKind": "agent_running",
              "phase": "running",
              "machine": { "machineKey": "machine:one", "name": "Studio", "online": true },
              "project": { "projectId": "project:one", "name": "ADE" },
              "title": "Survivor",
              "preview": "Working",
              "privacyPreview": "Agent activity",
              "destination": { "kind": "session", "sessionId": "session-survivor" },
              "actions": [],
              "occurredAt": "2026-08-01T11:59:00Z",
              "updatedAt": "2026-08-01T12:00:00Z"
            },
            {
              "contractVersion": 1,
              "revision": 2,
              "kind": "agent"
            }
          ]
        }
        """#.utf8)

        let snapshot = try XCTUnwrap(ADESharedContainer.decodeAttentionSnapshot(from: data))

        XCTAssertEqual(snapshot.items.map(\.id), ["survivor"])
    }

    func testUnknownDestinationKeepsRowRenderableWithoutADeepLink() throws {
        let data = Data(#"""
        {
          "contractVersion": 1,
          "revision": 3,
          "generatedAt": "2026-08-01T12:00:00Z",
          "items": [{
            "contractVersion": 1,
            "id": "future-destination",
            "revision": 1,
            "fingerprint": "future-destination:1",
            "kind": "agent",
            "eventKind": "agent_running",
            "phase": "running",
            "machine": { "machineKey": "machine:one", "name": "Studio", "online": true },
            "project": { "projectId": "project:one", "name": "ADE" },
            "title": "Future destination",
            "preview": "Still render this row",
            "privacyPreview": "Agent activity",
            "destination": { "kind": "future_surface", "route": "somewhere-new" },
            "actions": [],
            "occurredAt": "2026-08-01T11:59:00Z",
            "updatedAt": "2026-08-01T12:00:00Z"
          }]
        }
        """#.utf8)

        let snapshot = try XCTUnwrap(ADESharedContainer.decodeAttentionSnapshot(from: data))
        let item = try XCTUnwrap(snapshot.items.first)
        let row = ActivityRowPresentation(item: item)

        XCTAssertEqual(item.destination, .unrecognized("future_surface"))
        XCTAssertNil(item.deepLinkURL)
        XCTAssertEqual(row.id, "future-destination")
        XCTAssertEqual(row.title, "Future destination")
        XCTAssertNil(row.deepLink)
        XCTAssertNil(row.sessionId)
        XCTAssertNil(row.prNumber)
    }

    func testActivityTierAndStatusSinceRoundTrip() throws {
        let statusSince = Date(timeIntervalSince1970: 1_754_046_000)
        let snapshot = AccountAttentionSnapshot(
            revision: 7,
            generatedAt: Date(timeIntervalSince1970: 1_754_046_100),
            items: [
                makeItem(
                    id: "round-trip",
                    phase: .running,
                    activityTier: "ambient",
                    statusSince: statusSince
                )
            ],
            itemsTruncated: false
        )
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601

        let encoded = try encoder.encode(snapshot)
        let decoded = try XCTUnwrap(ADESharedContainer.decodeAttentionSnapshot(from: encoded))
        let item = try XCTUnwrap(decoded.items.first)

        XCTAssertEqual(item.activityTier, "ambient")
        XCTAssertEqual(item.tier, .ambient)
        XCTAssertEqual(item.statusSince, statusSince)
        XCTAssertEqual(decoded.itemsTruncated, false)
    }

    func testTierDefaultsFromPhaseWhenActivityTierIsAbsent() {
        XCTAssertEqual(makeItem(id: "needs-you", phase: .needsYou).tier, .signal)
        XCTAssertEqual(makeItem(id: "blocked", phase: .blocked).tier, .signal)
        XCTAssertEqual(makeItem(id: "failed", phase: .failed).tier, .signal)
        XCTAssertEqual(makeItem(id: "checks-failing", phase: .checksFailing).tier, .signal)
        XCTAssertEqual(makeItem(id: "review-requested", phase: .reviewRequested).tier, .signal)
        XCTAssertEqual(makeItem(id: "changes-requested", phase: .changesRequested).tier, .signal)
        XCTAssertEqual(makeItem(id: "merge-ready", phase: .mergeReady).tier, .signal)
        XCTAssertEqual(makeItem(id: "starting", phase: .starting).tier, .ambient)
        XCTAssertEqual(makeItem(id: "running", phase: .running).tier, .ambient)
        XCTAssertEqual(makeItem(id: "completed", phase: .completed).tier, .ambient)
        XCTAssertEqual(makeItem(id: "stale", phase: .stale).tier, .ambient)
        XCTAssertEqual(makeItem(id: "open", phase: .open).tier, .ambient)
        XCTAssertEqual(makeItem(id: "merged", phase: .merged).tier, .ambient)
        XCTAssertEqual(makeItem(id: "closed", phase: .closed).tier, .ambient)
        XCTAssertEqual(
            makeItem(id: "future", phase: .unrecognized("future_phase")).tier,
            .ambient
        )
        XCTAssertTrue(makeItem(id: "legacy-signal", phase: .needsYou).needsInbox)
        XCTAssertFalse(
            makeItem(id: "idle-needs-you", phase: .needsYou, activityTier: "idle").needsInbox
        )
        XCTAssertEqual(
            makeItem(id: "unknown-tier", phase: .running, activityTier: "future_tier").tier,
            .ambient,
            "only an explicit idle publisher tier may derive idle"
        )
    }

    private func assertUnknownRoundTrip<Value: Codable & Equatable>(
        _ type: Value.Type,
        rawValue: String,
        expected: Value,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let encodedRawValue = try JSONEncoder().encode(rawValue)
        let decoded = try JSONDecoder().decode(type, from: encodedRawValue)
        XCTAssertEqual(decoded, expected, file: file, line: line)

        let reencoded = try JSONEncoder().encode(decoded)
        XCTAssertEqual(
            try JSONDecoder().decode(String.self, from: reencoded),
            rawValue,
            file: file,
            line: line
        )
    }

    private func makeItem(
        id: String,
        phase: AccountAttentionPhase,
        activityTier: String? = nil,
        statusSince: Date? = nil
    ) -> AccountAttentionItem {
        let timestamp = Date(timeIntervalSince1970: 1_754_046_000)
        return AccountAttentionItem(
            id: id,
            revision: 1,
            fingerprint: "fingerprint-\(id)",
            kind: .agent,
            eventKind: .agentRunning,
            phase: phase,
            activityTier: activityTier,
            statusSince: statusSince,
            machine: AccountAttentionMachine(
                machineKey: "machine:one",
                name: "Studio",
                online: true,
                lastSeenAt: timestamp
            ),
            project: AccountAttentionProject(projectId: "project:one", name: "ADE"),
            title: "Agent run",
            preview: "Working",
            privacyPreview: "Agent activity",
            destination: .session(sessionId: "session-\(id)", itemId: nil, eventId: nil),
            occurredAt: timestamp,
            updatedAt: timestamp
        )
    }

    // MARK: - Multi-machine perf contracts (Timestamps, Widgets, Roster Delta)

    func testRemoteRosterTimestampFastASCIIParityWithISO8601DateFormatter() {
        let fractionalFormatter = ISO8601DateFormatter()
        fractionalFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let wholeFormatter = ISO8601DateFormatter()
        wholeFormatter.formatOptions = [.withInternetDateTime]

        let samples: [String] = [
            "1970-01-01T00:00:00Z",
            "1999-12-31T23:59:59.999Z",
            "2000-02-29T12:34:56.789Z",
            "2024-02-29T00:00:00Z",
            "2026-07-04T18:45:12.5Z",
            "2026-07-04T18:45:12.05Z",
            "2026-07-04T18:45:12.005Z",
            "2026-07-04T18:45:12.123456Z", // >3 fractional digits -> formatter fallback
            "2026-07-04T18:45:12+05:30",
            "2026-07-04T18:45:12.250-07:00",
            "2026-07-04T00:00:00-00:00",
            "2099-11-30T23:59:59+14:00",
            "  2026-03-15T09:10:11.321z  ",
            "2026-03-15 09:10:11Z",
            "not-a-timestamp",
            "2026-02-30T12:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-01-01T24:00:00Z",
            ""
        ]

        // Lowercase 't'/'z' must fall back to ISO8601DateFormatter rather than fast-pathing.
        XCTAssertNil(RemoteRosterTimestamp.fastParseASCII("2026-03-15t09:10:11.321Z"))
        XCTAssertNil(RemoteRosterTimestamp.fastParseASCII("2026-03-15T09:10:11.321z"))

        for raw in samples {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let expected = fractionalFormatter.date(from: trimmed) ?? wholeFormatter.date(from: trimmed)
            let actual = RemoteRosterTimestamp.parseDate(raw)
            if let expected {
                XCTAssertNotNil(actual, "expected valid date for \(raw)")
                XCTAssertEqual(actual!.timeIntervalSince1970, expected.timeIntervalSince1970, accuracy: 0.0005, "mismatch for \(raw)")
            } else {
                XCTAssertNil(actual, "expected nil for invalid timestamp \(raw)")
            }
            // Repeated parse exercises the 2-generation bounded cache with identical result.
            XCTAssertEqual(RemoteRosterTimestamp.parseDate(raw), actual, "cache mismatch for \(raw)")
        }
    }

    func testSignedInFreshAccountAttentionSkipsWidgetReloadAndSignedOutPreservesLeadPreview() {
        let now = Date(timeIntervalSince1970: 1_765_000_000)
        func makeWorkspace(
            leadPreview: String,
            secondPreview: String,
            elapsed: Int,
            generatedAt: Date? = nil
        ) -> WorkspaceSnapshot {
            WorkspaceSnapshot(
                generatedAt: generatedAt ?? now,
                agents: [
                    AgentSnapshot(
                        sessionId: "lead",
                        provider: "claude",
                        title: "Lead agent",
                        status: "running",
                        awaitingInput: false,
                        lastActivityAt: now,
                        elapsedSeconds: elapsed,
                        preview: leadPreview,
                        progress: nil,
                        phase: nil,
                        toolCalls: 3
                    ),
                    AgentSnapshot(
                        sessionId: "second",
                        provider: "codex",
                        title: "Second agent",
                        status: "running",
                        awaitingInput: false,
                        lastActivityAt: now.addingTimeInterval(-5),
                        elapsedSeconds: elapsed + 5,
                        preview: secondPreview,
                        progress: nil,
                        phase: nil,
                        toolCalls: 1
                    ),
                ],
                prs: [],
                connection: "connected",
                awaitingInputCount: 0,
                idleCount: 0
            )
        }

        let freshAccount = AccountAttentionSnapshot(
            revision: 1,
            generatedAt: now.addingTimeInterval(-3_600),
            machines: [],
            items: []
        )
        let staleAccount = AccountAttentionSnapshot(
            revision: 1,
            generatedAt: now.addingTimeInterval(-90_000),
            machines: [],
            items: []
        )

        let base = makeWorkspace(leadPreview: "Step 1", secondPreview: "Other 1", elapsed: 10)
        // Signed in with fresh <24h AccountAttentionSnapshot -> never reloads widget timelines.
        let signedInGate = SyncService.shouldReloadWidgetTimelines(
            for: base,
            previousSignature: nil,
            isSignedIn: true,
            attentionSnapshot: freshAccount,
            now: now
        )
        XCTAssertFalse(signedInGate.shouldReload)

        // Signed out (or stale >24h account snapshot) -> reloads on first write.
        let initial = SyncService.shouldReloadWidgetTimelines(
            for: base,
            previousSignature: nil,
            isSignedIn: false,
            attentionSnapshot: nil,
            now: now
        )
        XCTAssertTrue(initial.shouldReload)

        // Elapsed seconds and non-lead preview churn do NOT trigger a widget reload.
        let noisyTick = makeWorkspace(leadPreview: "Step 1", secondPreview: "Other 999", elapsed: 75)
        let afterNoise = SyncService.shouldReloadWidgetTimelines(
            for: noisyTick,
            previousSignature: initial.nextSignature,
            isSignedIn: false,
            attentionSnapshot: nil,
            now: now
        )
        XCTAssertFalse(afterNoise.shouldReload)

        // Lead running agent preview change DOES still reload in signed-out / stale fallback.
        let leadTick = makeWorkspace(leadPreview: "Step 2", secondPreview: "Other 999", elapsed: 76)
        let afterLeadChange = SyncService.shouldReloadWidgetTimelines(
            for: leadTick,
            previousSignature: initial.nextSignature,
            lastReloadedAt: initial.nextReloadedAt,
            isSignedIn: true,
            attentionSnapshot: staleAccount,
            now: now
        )
        XCTAssertTrue(afterLeadChange.shouldReload)

        // Switching to an active account feed clears cached fallback signature so
        // the first fallback write after expiry/sign-out reloads even with identical content.
        let duringAccountFeed = SyncService.shouldReloadWidgetTimelines(
            for: base,
            previousSignature: initial.nextSignature,
            lastReloadedAt: initial.nextReloadedAt,
            isSignedIn: true,
            attentionSnapshot: freshAccount,
            now: now
        )
        XCTAssertFalse(duringAccountFeed.shouldReload)
        XCTAssertNil(duringAccountFeed.nextSignature)
        XCTAssertNil(duringAccountFeed.nextReloadedAt)
        let firstAfterExpiry = SyncService.shouldReloadWidgetTimelines(
            for: base,
            previousSignature: duringAccountFeed.nextSignature,
            lastReloadedAt: duringAccountFeed.nextReloadedAt,
            isSignedIn: true,
            attentionSnapshot: staleAccount,
            now: now
        )
        XCTAssertTrue(firstAfterExpiry.shouldReload)

        // Freshness restoration: identical content skips inside 90s, reloads past 90s.
        let withinFreshWindow = now.addingTimeInterval(60)
        let freshIdentical = makeWorkspace(
            leadPreview: "Step 1",
            secondPreview: "Other 1",
            elapsed: 70,
            generatedAt: withinFreshWindow
        )
        let withinWindowDecision = SyncService.shouldReloadWidgetTimelines(
            for: freshIdentical,
            previousSignature: initial.nextSignature,
            lastReloadedAt: initial.nextReloadedAt,
            isSignedIn: false,
            attentionSnapshot: nil,
            now: withinFreshWindow
        )
        XCTAssertFalse(withinWindowDecision.shouldReload)

        let pastStaleThreshold = now.addingTimeInterval(95)
        let restoredFresh = makeWorkspace(
            leadPreview: "Step 1",
            secondPreview: "Other 1",
            elapsed: 105,
            generatedAt: pastStaleThreshold
        )
        let restoredDecision = SyncService.shouldReloadWidgetTimelines(
            for: restoredFresh,
            previousSignature: withinWindowDecision.nextSignature,
            lastReloadedAt: withinWindowDecision.nextReloadedAt,
            isSignedIn: false,
            attentionSnapshot: nil,
            now: pastStaleThreshold
        )
        XCTAssertTrue(restoredDecision.shouldReload)
        XCTAssertEqual(restoredDecision.nextReloadedAt, pastStaleThreshold)
    }

    func testRosterDeltaAndLiveMetaOnlyMatchBruteForceActivityOrderAcrossThousandDeltas() {
        // Deterministic SplitMix64 PRNG so this 1,000-delta property check is reproducible.
        var rngState: UInt64 = 0xD00D_F00D_1234_5678
        func nextRand() -> UInt64 {
            rngState &+= 0x9E37_79B9_7F4A_7C15
            var z = rngState
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }

        let baseEpoch: TimeInterval = 1_765_000_000
        let iso = ISO8601DateFormatter()
        func ts(_ offsetSeconds: Int) -> String {
            iso.string(from: Date(timeIntervalSince1970: baseEpoch + Double(offsetSeconds)))
        }

        let projectCount = 8
        let chatsPerProject = 12
        var current: [RemoteRosterProject] = (0..<projectCount).map { p in
            let pid = "proj-\(p)"
            let chats: [RemoteRosterChat] = (0..<chatsPerProject).map { c in
                RemoteRosterChat(
                    id: "\(pid)-chat-\(c)",
                    laneId: "\(pid)-lane-\(c % 3)",
                    chatSessionId: nil,
                    title: "Chat \(c)",
                    provider: "claude",
                    model: "claude-opus",
                    toolType: "claude-chat",
                    status: c % 4 == 0 ? .running : .idle,
                    awaitingInput: false,
                    pinned: nil,
                    archived: nil,
                    lastActivityAt: ts((p * 100) + (c * 7)),
                    lifecycleUpdatedAt: ts((p * 100) + (c * 7)),
                    preview: "initial"
                )
            }
            return RemoteRosterProject(
                projectId: pid,
                rootPath: "/repo/\(pid)",
                displayName: "Project \(p)",
                iconDataUrl: nil,
                lastOpenedAt: ts(p * 10),
                booted: true,
                runningCount: 3,
                attentionCount: 0,
                lanes: (0..<3).map {
                    RemoteRosterLane(
                        id: "\(pid)-lane-\($0)",
                        name: "lane \($0)",
                        color: nil,
                        icon: nil,
                        laneType: "worktree",
                        branchRef: "main"
                    )
                },
                chats: chats
            )
        }

        /// Chat ids newest first. Working chats with no resting one between
        /// them have no order: they come sorted by id.
        func bruteForceOrder(
            _ projects: [RemoteRosterProject],
            by time: KeyPath<RemoteRosterChat, String?>
        ) -> [String] {
            let sorted = projects.flatMap(\.chats).enumerated().sorted { lhs, rhs in
                let lAt = lhs.element[keyPath: time] ?? ""
                let rAt = rhs.element[keyPath: time] ?? ""
                if lAt != rAt { return lAt > rAt }
                return lhs.offset < rhs.offset
            }.map(\.element)
            var order: [String] = []
            var working: [String] = []
            for chat in sorted {
                if chat.status == .running {
                    working.append(chat.id)
                } else {
                    order += working.sorted()
                    order.append(chat.id)
                    working = []
                }
            }
            return order + working.sorted()
        }

        var seq = 1
        var clockOffset = 2_000
        for step in 0..<1_000 {
            seq += 1
            // As the host does, most steps move both times together.
            let movesLifecycle = nextRand() % 4 != 0
            let pIndex = Int(nextRand() % UInt64(projectCount))
            let cIndex = Int(nextRand() % UInt64(chatsPerProject))
            let project = current[pIndex]
            var patchedChat = project.chats[cIndex]
            patchedChat.preview = "delta-\(step)"

            let mode = Int(nextRand() % 5)
            switch mode {
            case 0:
                // Preview-only change (same timestamp): must be liveMetaOnly.
                break
            case 1:
                // Advance timestamp to newest: flips order unless already #1.
                clockOffset += 5
                patchedChat.lastActivityAt = ts(clockOffset)
            case 2:
                // Small timestamp nudge that may or may not cross a neighbor.
                let delta = Int(nextRand() % 40) - 20
                let base = (RemoteRosterTimestamp.parseDate(patchedChat.lastActivityAt)?.timeIntervalSince1970 ?? baseEpoch)
                patchedChat.lastActivityAt = iso.string(from: Date(timeIntervalSince1970: base + Double(delta)))
            case 3:
                // Status change -> structural change, NEVER liveMetaOnly.
                patchedChat.status = patchedChat.status == .running ? .idle : .running
            default:
                // Equal-timestamp tie case.
                let otherProject = current[Int(nextRand() % UInt64(projectCount))]
                patchedChat.lastActivityAt = otherProject.chats[Int(nextRand() % UInt64(chatsPerProject))].lastActivityAt
            }
            if movesLifecycle { patchedChat.lifecycleUpdatedAt = patchedChat.lastActivityAt }

            let deltaPayload = RemoteRosterDeltaPayload(
                seq: seq,
                changed: nil,
                removed: nil,
                patched: [
                    RemoteRosterProjectPatch(
                        projectId: project.projectId,
                        head: nil,
                        chats: [patchedChat],
                        removedChatIds: nil,
                        order: nil
                    )
                ]
            )
            guard case let .applied(next, appliedSeq) = rosterApplyDelta(
                current: current,
                currentSeq: seq - 1,
                delta: deltaPayload
            ) else {
                XCTFail("expected .applied at step \(step)")
                return
            }
            XCTAssertEqual(appliedSeq, seq)
            let optimizedLiveMetaOnly = rosterChangeIsLiveMetaOnly(previous: current, next: next)

            // Independent reference projection mirroring RemoteRosterChat's structural fields
            // (without accessing `fileprivate withoutLiveMeta` across module files).
            func referenceStructuralProjection(_ chat: RemoteRosterChat) -> RemoteRosterChat {
                var copy = chat
                copy.preview = nil
                copy.lastActivityAt = nil
                copy.lifecycleUpdatedAt = nil
                return copy
            }

            let structuralSame = { () -> Bool in
                guard current.count == next.count else { return false }
                for (a, b) in zip(current, next) {
                    if a.projectId != b.projectId || a.chats.count != b.chats.count { return false }
                    var headA = a; var headB = b
                    headA.chats = []; headB.chats = []
                    if headA != headB { return false }
                    for (ca, cb) in zip(a.chats, b.chats) {
                        if ca.id != cb.id || referenceStructuralProjection(ca) != referenceStructuralProjection(cb) { return false }
                    }
                }
                return true
            }()
            let expectedLiveMetaOnly = structuralSame
                && [\RemoteRosterChat.lastActivityAt, \RemoteRosterChat.lifecycleUpdatedAt].allSatisfy {
                    bruteForceOrder(current, by: $0) == bruteForceOrder(next, by: $0)
                }
            XCTAssertEqual(
                optimizedLiveMetaOnly,
                expectedLiveMetaOnly,
                "liveMetaOnly diverged at step \(step) (mode \(mode))"
            )
            current = next
        }
    }
}
