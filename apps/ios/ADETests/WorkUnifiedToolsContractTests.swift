import XCTest
@testable import ADE

/// Wire and lifecycle contracts for unified iOS Work Tools, Source Switching,
/// Cloud iPhone idle policy, and the isolated "Now Live" pill store:
/// - `chat.getDeviceSources` wire decoding handles `{"kind":"cloud"}` and
///   `{"kind":"machine", ...}`, drops invalid `"cloud"` entries for non-iOS
///   tools, and encodes `chat.setDeviceSource` wire targets accurately.
/// - `WorkToolHoldRecord` decoding preserves `held` / `waiting` phase,
///   trimmed reason, and lane scope for `Take over` / `Return to agent`.
/// - `cloudIphoneIdleSeconds` enforces per-provider timeout parity (NoMac 120s
///   vs Revyl 300s) and honors explicit server `idleSeconds` overrides.
/// - `WorkNowLivePillStore` swipe-dismiss tucks streams into the header dot,
///   stays dismissed across heartbeat ticks of the same stream, and reappears
///   only when a genuinely new stream starts or the user reveals it.
final class WorkUnifiedToolsContractTests: XCTestCase {
  func testDeviceSourcesWireDecodingAndTargetEncoding() throws {
    let raw = #"{"sessionId":"chat-1","sources":{"ios":{"kind":"cloud","chosenAt":"2026-12-09T10:00:00Z"},"android":{"kind":"machine","machineKey":"mac-studio","machineName":"Mac Studio","chosenAt":"2026-12-09T10:01:00Z"},"screen":{"kind":"cloud"}}}"#
    let decoded = try JSONDecoder().decode(WorkChatDeviceSourcesResult.self, from: Data(raw.utf8))

    XCTAssertEqual(decoded.sessionId, "chat-1")
    XCTAssertEqual(decoded.sources[.ios], .cloud(chosenAt: "2026-12-09T10:00:00Z"))
    XCTAssertEqual(decoded.sources[.ios]?.isCloud, true)
    XCTAssertEqual(decoded.sources[.ios]?.machineKey, WorkToolMachineOption.cloudIphoneKey)

    if case .machine(let key, let name, let chosenAt)? = decoded.sources[.android] {
      XCTAssertEqual(key, "mac-studio")
      XCTAssertEqual(name, "Mac Studio")
      XCTAssertEqual(chosenAt, "2026-12-09T10:01:00Z")
    } else {
      XCTFail("Expected machine choice for android")
    }

    // Only iOS runs on DAEX Cloud iPhone; invalid cloud entry for screen must be dropped.
    XCTAssertNil(decoded.sources[.screen])

    XCTAssertEqual(WorkDeviceSourceTarget.here.wireValue["kind"] as? String, "here")
    XCTAssertEqual(WorkDeviceSourceTarget.cloud.wireValue["kind"] as? String, "cloud")
    let machineWire = WorkDeviceSourceTarget.machine(machineKey: "mac-1", machineName: "Mac 1").wireValue
    XCTAssertEqual(machineWire["kind"] as? String, "machine")
    XCTAssertEqual(machineWire["machineKey"] as? String, "mac-1")
    XCTAssertEqual(machineWire["machineName"] as? String, "Mac 1")
  }

  func testToolHoldRecordWireDecoding() throws {
    let waitingRaw = #"{"holdId":"h-1","chatSessionId":"c-1","laneId":"lane-1","kind":"ios","origin":"agent","phase":"waiting","reason":"  Sign in to TestFlight  "}"#
    let waiting = try JSONDecoder().decode(WorkToolHoldRecord.self, from: Data(waitingRaw.utf8))
    XCTAssertEqual(waiting.id, "h-1")
    XCTAssertTrue(waiting.isWaiting)
    XCTAssertFalse(waiting.isHeld)
    XCTAssertEqual(waiting.reason, "Sign in to TestFlight")

    let heldRaw = #"{"holdId":"h-2","laneId":"lane-1","kind":"screen","origin":"person","phase":"held","reason":"   "}"#
    let held = try JSONDecoder().decode(WorkToolHoldRecord.self, from: Data(heldRaw.utf8))
    XCTAssertTrue(held.isHeld)
    XCTAssertFalse(held.isWaiting)
    XCTAssertNil(held.reason)
  }

  func testCloudIphoneIdleSecondsPerProvider() throws {
    let nomacPhone = try JSONDecoder().decode(
      CloudIphoneStatus.self,
      from: Data(#"{"phone":{"id":"p1","state":"ready","idleSeconds":120}}"#.utf8)
    )
    XCTAssertEqual(cloudIphoneIdleSeconds(nomacPhone.phone), 120)
    XCTAssertEqual(cloudIphoneIdleMinutes(nomacPhone.phone), 2)

    let revylPhone = try JSONDecoder().decode(
      CloudIphoneStatus.self,
      from: Data(#"{"phone":{"id":"p2","state":"ready","idleSeconds":300}}"#.utf8)
    )
    XCTAssertEqual(cloudIphoneIdleSeconds(revylPhone.phone), 300)
    XCTAssertEqual(cloudIphoneIdleMinutes(revylPhone.phone), 5)

    // Older servers before per-provider idleSeconds fall back to NoMac's 120s (2 min).
    let olderServerPhone = try JSONDecoder().decode(
      CloudIphoneStatus.self,
      from: Data(#"{"phone":{"id":"p3","state":"ready"}}"#.utf8)
    )
    XCTAssertEqual(cloudIphoneIdleSeconds(olderServerPhone.phone), 120)
    XCTAssertEqual(cloudIphoneIdleMinutes(olderServerPhone.phone), 2)
  }

  func testDeviceKindPlatformEligibility() {
    XCTAssertTrue(WorkDeviceKind.ios.runsOnPlatform("darwin"))
    XCTAssertFalse(WorkDeviceKind.ios.runsOnPlatform("linux"))
    XCTAssertTrue(WorkDeviceKind.ios.runsOnCloud)

    XCTAssertTrue(WorkDeviceKind.android.runsOnPlatform("linux"))
    XCTAssertTrue(WorkDeviceKind.android.runsOnPlatform("win32"))
    XCTAssertFalse(WorkDeviceKind.android.runsOnCloud)

    XCTAssertTrue(WorkDeviceKind.screen.runsOnPlatform("darwin"))
    XCTAssertTrue(WorkDeviceKind.screen.runsOnPlatform("linux"))
    XCTAssertFalse(WorkDeviceKind.screen.runsOnCloud)
  }

  @MainActor
  func testNowLivePillStoreDismissStaysTuckedAcrossTicksAndReappearsOnNewStream() {
    let store = WorkNowLivePillStore()
    let sim = WorkNowLiveStreamItem(
      id: "sim:lane-1",
      kind: .simulator(laneId: "lane-1", remoteMachine: nil),
      title: "iPhone 17 Pro",
      statusText: "Live",
      symbolName: "iphone",
      isAgentActive: false,
      chip: nil
    )
    let cloud = WorkNowLiveStreamItem(
      id: "cloudIphone:cloud-1",
      kind: .cloudIphone(phoneId: "cloud-1"),
      title: "\(Brand.cloudName) iPhone",
      statusText: "Live",
      symbolName: "iphone.gen3",
      isAgentActive: false,
      chip: nil
    )

    store.update(WorkNowLivePillSnapshot(streams: [sim], activeToolTabs: [.ios]))
    XCTAssertTrue(store.isPillVisible)
    XCTAssertFalse(store.isTuckedInHeader)

    // Swipe-dismiss tucks into header Tools dot.
    store.dismissToHeader()
    XCTAssertFalse(store.isPillVisible)
    XCTAssertTrue(store.isTuckedInHeader)

    // Heartbeat / status change on the same stream must NOT pop the pill back out.
    let simActive = WorkNowLiveStreamItem(
      id: "sim:lane-1",
      kind: .simulator(laneId: "lane-1", remoteMachine: nil),
      title: "iPhone 17 Pro",
      statusText: "Agent tapping…",
      symbolName: "iphone",
      isAgentActive: true,
      chip: nil
    )
    store.update(WorkNowLivePillSnapshot(streams: [simActive], activeToolTabs: [.ios]))
    XCTAssertFalse(store.isPillVisible)
    XCTAssertTrue(store.isTuckedInHeader)

    // A genuinely new stream (Cloud iPhone) brings the pill back cleanly.
    store.update(WorkNowLivePillSnapshot(streams: [cloud, simActive], activeToolTabs: [.ios]))
    XCTAssertTrue(store.isPillVisible)
    XCTAssertFalse(store.isTuckedInHeader)
    XCTAssertEqual(store.snapshot.extraCount, 1)

    // Stopping all visual streams clears dismiss state for the next run.
    store.dismissToHeader()
    store.update(.empty)
    XCTAssertFalse(store.isDismissed)
    XCTAssertFalse(store.isPillVisible)
    XCTAssertFalse(store.isTuckedInHeader)
  }

  @MainActor
  func testCloudIphoneLiveStoreRejectsStaleRepliesAfterAccountClear() throws {
    let store = CloudIphoneLiveStore.shared
    store.clear()
    let beforeClearGen = store.generation

    let accountAStatus = try JSONDecoder().decode(
      CloudIphoneStatus.self,
      from: Data(#"{"phone":{"id":"acct-a-phone","device":"iphone16pro","state":"ready","idleSeconds":120}}"#.utf8)
    )
    store.noteStatus(accountAStatus, generation: beforeClearGen)
    XCTAssertEqual(store.badge?.phoneId, "acct-a-phone")

    // Account sign-out clears the live badge and bumps the generation.
    store.clear()
    XCTAssertNil(store.badge)
    XCTAssertNil(store.latestStatus)
    XCTAssertNotEqual(store.generation, beforeClearGen)

    // An in-flight status poll started under account A must NOT repopulate account B's UI.
    store.noteStatus(accountAStatus, generation: beforeClearGen)
    XCTAssertNil(store.badge)
    XCTAssertNil(store.latestStatus)

    // A fresh status under the new generation lands normally, then clean up.
    let accountBStatus = try JSONDecoder().decode(
      CloudIphoneStatus.self,
      from: Data(#"{"phone":{"id":"acct-b-phone","device":"iphone16pro","state":"ready","idleSeconds":300}}"#.utf8)
    )
    store.noteStatus(accountBStatus, generation: store.generation)
    XCTAssertEqual(store.badge?.phoneId, "acct-b-phone")
    XCTAssertEqual(store.badge?.idleSeconds, 300)
    store.clear()
  }

  @MainActor
  func testReplacingPaneDuringFoldKeepsStreamOwnership() throws {
    let stage = LiveStage()
    stage.hostLayoutChanged(isWide: true)
    stage.open(.simulator(nil), laneId: "lane", chatSessionId: "chat", fromPane: true, onClose: nil)
    let session = try XCTUnwrap(stage.session?.id)
    let original = UUID()
    let bounds = CGRect(x: 0, y: 0, width: 360, height: 720)
    stage.setAnchor(bounds, slot: original, session: session)
    stage.anchorGone(slot: original, session: session)
    // A gap between the two slot callbacks must not uncover the chat.
    XCTAssertEqual(stage.anchor, bounds)
    stage.hostLayoutChanged(isWide: false)
    XCTAssertNil(stage.anchor)
    stage.hostLayoutChanged(isWide: true)
    stage.open(.simulator(nil), laneId: "lane", chatSessionId: "chat", fromPane: true, onClose: nil)
    let replacement = UUID()
    stage.setAnchor(bounds, slot: replacement, session: session)
    // An outgoing pane can issue a late teardown after the new one bound.
    stage.anchorGone(slot: original, session: session)
    XCTAssertEqual(stage.session?.id, session)
    XCTAssertEqual(stage.anchor, bounds)
    stage.close()
    XCTAssertNil(stage.session)
    XCTAssertNil(stage.anchor)
  }

  func testLiveStageEffectiveArrangementMatchesActualPresentation() {
    // Full-screen presentation must ALWAYS report .fullScreen even when the
    // remembered preference is .beside (prevents Screenshot 1 mismatch).
    XCTAssertEqual(LiveStagePresentation.fullScreen.effectiveArrangement(fallback: .beside), .fullScreen)
    XCTAssertEqual(LiveStagePresentation.fullScreen.effectiveArrangement(fallback: .above), .fullScreen)
    XCTAssertEqual(LiveStagePresentation.pane(.beside).effectiveArrangement(fallback: .fullScreen), .beside)
    XCTAssertEqual(LiveStagePresentation.pane(.above).effectiveArrangement(fallback: .beside), .above)
    XCTAssertEqual(LiveStagePresentation.hidden.effectiveArrangement(fallback: .beside), .beside)
  }

  @MainActor
  func testDuoWorkPaneModelGridAndBackNavigationLifecycle() {
    let model = DuoWorkPaneModel()
    var openTransitions: [Bool] = []
    model.willChangeOpen = { openTransitions.append($0) }

    // Opening Tools lands on the Bento grid.
    model.openGrid()
    XCTAssertTrue(model.isOpen)
    XCTAssertTrue(model.showsGrid)
    XCTAssertNil(model.tab)
    XCTAssertEqual(openTransitions, [true])

    // Opening a remote simulator preserves targetLaneId without re-firing willChangeOpen.
    model.open(.simulator, targetLaneId: "remote::mac-studio::lane-9")
    XCTAssertTrue(model.isOpen)
    XCTAssertFalse(model.showsGrid)
    XCTAssertEqual(model.tab, .simulator)
    XCTAssertEqual(model.targetLaneId, "remote::mac-studio::lane-9")
    XCTAssertEqual(openTransitions, [true])

    // Returning to the Bento grid keeps the pane open and clears tool/target.
    model.backToGrid()
    XCTAssertTrue(model.isOpen)
    XCTAssertTrue(model.showsGrid)
    XCTAssertNil(model.tab)
    XCTAssertNil(model.targetLaneId)
    XCTAssertEqual(openTransitions, [true])

    // Closing resets all pane state.
    model.close()
    XCTAssertFalse(model.isOpen)
    XCTAssertFalse(model.showsGrid)
    XCTAssertNil(model.tab)
    XCTAssertEqual(openTransitions, [true, false])
  }

  @MainActor
  func testLeadDeletePerRowConsentInvalidationAndBranchMismatchBlocking() throws {
    let baseURL = FileManager.default.temporaryDirectory.appendingPathComponent("ade-lead-risk-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    defer {
      service.disconnect(clearCredentials: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }

    // Legacy host omitting new optional risk fields decodes cleanly alongside full modern payload.
    let legacy = try JSONDecoder().decode(LaneDeleteRisk.self, from: Data(#"{"branchRef":"refs/heads/a","dirty":false}"#.utf8))
    XCTAssertNil(legacy.branchMismatch)
    XCTAssertNil(legacy.changedFiles)
    XCTAssertNil(legacy.relatedBranches)
    XCTAssertEqual(legacy.resolvedRemoteHostKind, .github)

    let modern = try JSONDecoder().decode(
      LaneDeleteRisk.self,
      from: Data(#"{"branchRef":"refs/heads/feat/x","dirty":true,"changedFileCount":2,"changedFiles":["a.swift","b.swift"],"checkedOutBranchRef":"other","branchMismatch":true,"remoteHostKind":"github","repoGithubUrl":"https://github.com/acme/repo","relatedBranches":[{"name":"other","isLaneBranch":false,"isCheckedOut":true,"existsLocal":true,"existsRemote":true,"otherLaneNames":[]},{"name":"feat/x","isLaneBranch":true,"isCheckedOut":false,"existsLocal":true,"existsRemote":true,"otherLaneNames":[]},{"name":"shared","isLaneBranch":false,"isCheckedOut":false,"existsLocal":true,"existsRemote":true,"otherLaneNames":["iphone-leads"]}]}"#.utf8)
    )
    XCTAssertEqual(modern.branchMismatch, true)
    XCTAssertEqual(modern.changedFiles, ["a.swift", "b.swift"])
    XCTAssertEqual(modern.relatedBranches?.count, 3)

    // Host-aware copy for unpublished local repos and DAEX-hosted Cloudflare Artifacts repos.
    let localOnlyRisk = LaneDeleteRisk(
      branchRef: "refs/heads/local-work",
      dirty: false,
      unpushedCommitCount: 2,
      remoteBranchExists: false,
      remoteHostKind: .local
    )
    let localOnlyAssessment = LaneDeleteRowAssessment.local(
      laneName: "local-work",
      branchName: "local-work",
      risk: localOnlyRisk,
      checkFailed: false,
      deleteLocalBranch: true,
      deleteRemoteBranch: false
    )
    XCTAssertNotNil(localOnlyRisk.remoteBranchBlocked)
    XCTAssertEqual(localOnlyAssessment.reasons.first?.text, "2 commits are only on this branch")
    XCTAssertFalse(localOnlyAssessment.reasons.contains { $0.text.localizedCaseInsensitiveContains("GitHub") })

    let daexHostedRisk = LaneDeleteRisk(
      branchRef: "refs/heads/artifacts-work",
      dirty: false,
      unpushedCommitCount: 1,
      remoteBranchExists: true,
      remoteHostKind: .daex
    )
    let daexAssessment = LaneDeleteRowAssessment.local(
      laneName: "artifacts-work",
      branchName: "artifacts-work",
      risk: daexHostedRisk,
      checkFailed: false,
      deleteLocalBranch: true,
      deleteRemoteBranch: true
    )
    XCTAssertEqual(daexHostedRisk.resolvedRemoteHostKind.remoteCheckLabel, "Delete on \(Brand.name)")
    XCTAssertTrue(daexAssessment.reasons.contains { $0.text.contains("synced to \(Brand.name)") })
    XCTAssertFalse(daexAssessment.reasons.contains { $0.text.localizedCaseInsensitiveContains("GitHub") })

    let lead = TerminalSessionSummary(
      id: "lead", laneId: "own", laneName: "own", ptyId: nil, tracked: false, pinned: false, manuallyNamed: false,
      goal: nil, toolType: "claude-chat", title: "Lead", status: "idle", startedAt: "2026-12-27T09:00:00Z",
      endedAt: nil, lastActivityAt: "2026-12-27T09:59:00Z", archivedAt: nil, settledAt: nil, exitCode: nil,
      transcriptPath: "", headShaStart: nil, headShaEnd: nil, lastOutputPreview: nil, summary: nil,
      runtimeState: "idle", resumeCommand: nil, resumeMetadata: nil, chatIdleSinceAt: nil, chatSessionId: nil,
      pendingInputItemId: nil, orchestrationParentSessionId: nil, spawnKind: nil,
      lead: createDefaultLeadConfig(seed: "lead", promotedAt: "2026-12-27T09:00:00Z")
    )
    let helperInOwn = TerminalSessionSummary(
      id: "helper-own", laneId: "own", laneName: "own", ptyId: nil, tracked: false, pinned: false, manuallyNamed: false,
      goal: nil, toolType: "codex-chat", title: "Helper in Lead lane", status: "idle", startedAt: "2026-12-27T09:10:00Z",
      endedAt: nil, lastActivityAt: "2026-12-27T09:58:00Z", archivedAt: nil, settledAt: nil, exitCode: nil,
      transcriptPath: "", headShaStart: nil, headShaEnd: nil, lastOutputPreview: nil, summary: nil,
      runtimeState: "idle", resumeCommand: nil, resumeMetadata: nil, chatIdleSinceAt: nil, chatSessionId: nil,
      pendingInputItemId: nil, orchestrationParentSessionId: "lead", spawnKind: .subagent, lead: nil
    )
    let mac = SyncPlace(machineKey: nil, projectId: "p", rootPath: nil)
    let ownRow = WorkLeadDeleteRow(
      id: "own", kind: .lane, own: true, name: "lead-lane", branch: "feat/lead", computer: "Mac",
      place: mac, laneId: "own", listedLaneId: "own", target: nil, cloud: nil, crew: [helperInOwn]
    )
    let mismatchRow = WorkLeadDeleteRow(
      id: "mismatch", kind: .lane, own: false, name: "mismatch-lane", branch: "feat/x", computer: "Mac",
      place: mac, laneId: "mismatch", listedLaneId: "mismatch", target: nil, cloud: nil, crew: []
    )
    let nestedRow = WorkLeadDeleteRow(
      id: "nested", kind: .lane, own: false, name: "nested-lane", branch: "feat/nested", computer: "Mac",
      place: mac, laneId: "nested", listedLaneId: "nested", target: nil, cloud: nil, crew: []
    )
    let cleanOwnRisk = LaneDeleteRisk(branchRef: "refs/heads/feat/lead", dirty: false, remoteBranchExists: true)
    let nestedRisk = LaneDeleteRisk(
      branchRef: "refs/heads/feat/nested",
      dirty: true,
      nestedRepoWarning: "Nested git repository at vendor/submod"
    )
    let model = WorkLeadDeleteModel(
      previewPlan: WorkLeadDeletePlan(lead: lead, place: mac, threads: [helperInOwn], threadPlaces: ["helper-own": mac], threadCount: 1),
      sync: service,
      rows: [ownRow, mismatchRow, nestedRow],
      work: ["own": .lane(cleanOwnRisk), "mismatch": .lane(modern), "nested": .lane(nestedRisk)],
      listed: ["own": [lead, helperInOwn], "mismatch": [], "nested": []]
    )

    // A branch switch warns without blocking deletion or requiring a second confirmation.
    let mismatchAssessment = model.assessment(for: mismatchRow)
    XCTAssertFalse(mismatchAssessment.isHardBlocked)
    XCTAssertFalse(mismatchAssessment.needsConfirmation)
    XCTAssertTrue(mismatchAssessment.hasBranchMismatch)
    XCTAssertTrue(mismatchAssessment.reasons.contains { $0.kind == .branchMismatch })

    // Only the exclusive checked-out local branch is selected. The original stays opt-in.
    XCTAssertFalse(model.depth(mismatchRow).localBranch)
    XCTAssertFalse(model.depth(mismatchRow).remoteBranch)
    XCTAssertEqual(model.selectedExtraLocalBranches(for: mismatchRow), ["other"])
    XCTAssertEqual(model.selectedExtraRemoteBranches(for: mismatchRow), [])

    // Nested git repo remains a hard blocker until unselected.
    XCTAssertTrue(model.assessment(for: nestedRow).isHardBlocked)
    XCTAssertFalse(model.canConfirm)
    model.toggle(nestedRow, false)
    XCTAssertFalse(model.assessment(for: nestedRow).isHardBlocked)
    XCTAssertTrue(model.canConfirm)

    // Unchecking Lead's own worktree lane auto-expands it and enables individual helper-chat selection.
    model.toggle(ownRow, false)
    XCTAssertTrue(model.opened.contains(ownRow.id))
    XCTAssertTrue(model.allowsPerChatSelection(ownRow))
    let helperChat = try XCTUnwrap(model.chats[ownRow.id]?.first { $0.id == "helper-own" })
    XCTAssertFalse(model.goes(helperChat, in: ownRow))
    model.toggle(helperChat, in: ownRow, true)
    XCTAssertTrue(model.goes(helperChat, in: ownRow))

    // Preflight riskSignature comparison halts when newly discovered work, swapped dirty files,
    // or a new branch switch appears after initial preview, while identical or cleaner checks proceed.
    let priorClean = LaneDeleteRowAssessment.local(
      laneName: "a", branchName: "feat/a",
      risk: LaneDeleteRisk(branchRef: "refs/heads/feat/a", dirty: false),
      checkFailed: false, deleteLocalBranch: true, deleteRemoteBranch: false
    )
    let freshDirtyA = LaneDeleteRowAssessment.local(
      laneName: "a", branchName: "feat/a",
      risk: LaneDeleteRisk(branchRef: "refs/heads/feat/a", dirty: true, changedFileCount: 1, changedFiles: ["a.swift"]),
      checkFailed: false, deleteLocalBranch: true, deleteRemoteBranch: false
    )
    let freshDirtyB = LaneDeleteRowAssessment.local(
      laneName: "a", branchName: "feat/a",
      risk: LaneDeleteRisk(branchRef: "refs/heads/feat/a", dirty: true, changedFileCount: 1, changedFiles: ["b.swift"]),
      checkFailed: false, deleteLocalBranch: true, deleteRemoteBranch: false
    )
    let freshMismatch = LaneDeleteRowAssessment.local(
      laneName: "a", branchName: "feat/a",
      risk: LaneDeleteRisk(branchRef: "refs/heads/feat/a", dirty: false, checkedOutBranchRef: "other", branchMismatch: true),
      checkFailed: false, deleteLocalBranch: true, deleteRemoteBranch: false
    )
    XCTAssertTrue(freshDirtyA.hasUnseenRiskCompared(to: priorClean))
    XCTAssertTrue(freshDirtyB.hasUnseenRiskCompared(to: freshDirtyA))
    XCTAssertFalse(freshDirtyA.hasUnseenRiskCompared(to: freshDirtyA))
    XCTAssertFalse(priorClean.hasUnseenRiskCompared(to: freshDirtyA))
    XCTAssertTrue(freshMismatch.hasUnseenRiskCompared(to: priorClean))

    // Protected primary branch reports isPrimaryBranchProtected and blocks remote branch deletion.
    let protectedRisk = LaneDeleteRisk(
      branchRef: "refs/heads/main",
      dirty: false,
      remoteBranchExists: true,
      relatedBranches: [LaneDeleteBranchInfo(name: "main", isLaneBranch: true, isCheckedOut: true, isProtected: true, existsLocal: true, existsRemote: true)]
    )
    XCTAssertTrue(protectedRisk.isPrimaryBranchProtected)
    XCTAssertNotNil(protectedRisk.remoteBranchBlocked)

    // DAEX Cloud lane parity contracts: optional archivedAt wire decoding & 30-day computer recovery wording.
    let overviewWithArchive = try JSONDecoder().decode(
      CloudLaneOverview.self,
      from: Data(#"{"laneId":"cl-1","laneName":"cloud-a","archivedAt":1766898000000}"#.utf8)
    )
    XCTAssertEqual(overviewWithArchive.archivedAt, 1_766_898_000_000)

    let overviewLegacy = try JSONDecoder().decode(
      CloudLaneOverview.self,
      from: Data(#"{"laneId":"cl-2","laneName":"cloud-b"}"#.utf8)
    )
    XCTAssertNil(overviewLegacy.archivedAt)

    let keptWithArchive = try JSONDecoder().decode(
      CloudLaneWithoutComputer.self,
      from: Data(#"{"laneId":"cl-3","laneName":"kept-a","archivedAt":1766901600000}"#.utf8)
    )
    XCTAssertEqual(keptWithArchive.archivedAt, 1_766_901_600_000)

    let cloudWithCopy = LaneDeleteRowAssessment.cloud(
      laneName: "cloud-a",
      unpushed: true,
      asleep: true,
      copyKept: true
    )
    let cloudNoCopy = LaneDeleteRowAssessment.cloud(
      laneName: "cloud-a",
      unpushed: true,
      asleep: true,
      copyKept: false
    )
    let cloudAsleepUnknown = LaneDeleteRowAssessment.cloud(
      laneName: "cloud-a",
      unpushed: nil,
      asleep: true,
      copyKept: true
    )
    XCTAssertEqual(cloudWithCopy.recovery, .kept30DaysOnComputer)
    XCTAssertEqual(cloudNoCopy.recovery, .noCopy)
    XCTAssertNotEqual(cloudWithCopy.riskSignature, cloudNoCopy.riskSignature)
    XCTAssertTrue(cloudAsleepUnknown.reasons.contains { $0.text.localizedCaseInsensitiveContains("asleep") })
  }
}
