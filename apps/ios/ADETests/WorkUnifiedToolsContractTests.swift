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
}
