import XCTest
@testable import ADE

/// Contracts for the real machine desktop stream lifecycle and temporary
/// display close semantics:
/// - Brief `.inactive` transitions (fold/unfold, Control Center, system sheets)
///   keep one stream connection alive with zero reload.
/// - `.background` releases control and pauses the stream without ending the display.
/// - Real disconnects and workspace <-> fleet route changes clean up and restart.
/// - Explicit close of a temporary display always confirms before ending it
///   (even when the window snapshot is empty) so unsaved work is protected,
///   distinct from background and switching displays.
final class MachineDesktopLifecycleTests: XCTestCase {
  @MainActor
  func testReplacingDisplayFitWaitsForCommittedChangeAndSkipsCancelledLayouts() async {
    let changes = MachineDesktopDisplayChanges()
    let (started, start) = AsyncStream<Void>.makeStream()
    let (replies, reply) = AsyncStream<Void>.makeStream()
    var events: [String] = []
    let first = Task {
      await changes.perform {
        events.append("sent trackpad")
        start.finish()
        for await _ in replies { break }
        if !Task.isCancelled { events.append("confirmed trackpad") }
      }
    }
    for await _ in started {}
    first.cancel()
    let stale = Task { await changes.perform { events.append("sent intermediate") } }
    stale.cancel()
    let (queued, entered) = AsyncStream<Void>.makeStream()
    let latest = Task {
      entered.finish()
      await changes.perform { events.append("sent touch") }
    }
    for await _ in queued {}
    XCTAssertTrue(changes.isChanging)
    reply.finish()
    await first.value
    await stale.value
    await latest.value
    XCTAssertEqual(events, ["sent trackpad", "confirmed trackpad", "sent touch"])
    XCTAssertFalse(changes.isChanging)
  }

  @MainActor
  func testSwitchBackToSharedDisplayWaitsForMatchingRetinaPicture() async throws {
    let session = MacDesktopLiveSession(laneId: "screen", subscriptionId: "sub", viewerLabel: nil, hostName: "Mac")
    func picture(_ width: Int, _ height: Int) async throws {
      let config = MacDesktopStreamConfig(codec: "avc1.640032", width: width, height: height, annexB: true)
      let data = try JSONEncoder().encode(config)
      let envelope = try XCTUnwrap(MacDesktopStreamRecordEnvelope([
        "subscriptionId": "sub", "kind": "config", "data": data.base64EncodedString()
      ]))
      await session.consume(MacDesktopStreamRecord(envelope: envelope, data: data))
    }
    try await picture(1688, 1200)
    session.displayMode = "virtual"
    session.beginDisplayChange(virtualFit: nil)
    session.confirmDisplayChange(.init(displayMode: "shared", ok: true, width: 1512, height: 982))
    let bounds = try XCTUnwrap(session.requestedFit)
    XCTAssertEqual(bounds, CGSize(width: 1512, height: 982))
    XCTAssertFalse(session.hasPictureForDisplay(bounds))
    try await picture(2560, 1662)
    XCTAssertTrue(session.hasPictureForDisplay(bounds))
    session.clearPendingDisplayChange()
    // Same-aspect switch (16:10 virtual → 16:10 shared Retina) must still wait for a new picture.
    try await picture(1280, 800)
    session.displayMode = "virtual"
    session.beginDisplayChange(virtualFit: nil)
    session.confirmDisplayChange(.init(displayMode: "shared", ok: true, width: 1440, height: 900))
    let sameAspectBounds = try XCTUnwrap(session.requestedFit)
    XCTAssertFalse(session.hasPictureForDisplay(sameAspectBounds))
    try await picture(2880, 1800)
    XCTAssertTrue(session.hasPictureForDisplay(sameAspectBounds))
    session.clearPendingDisplayChange()
    // New picture arriving before the subscribe reply must satisfy the transition immediately.
    try await picture(1280, 800)
    session.displayMode = "virtual"
    session.beginDisplayChange(virtualFit: nil)
    try await picture(2880, 1800)
    session.confirmDisplayChange(.init(displayMode: "shared", ok: true, width: 1440, height: 900))
    XCTAssertTrue(session.hasPictureForDisplay(sameAspectBounds))
    session.clearPendingDisplayChange()
    session.beginDisplayChange(virtualFit: CGSize(width: 1512, height: 982))
    session.confirmDisplayChange(.init(displayMode: "virtual", ok: true, width: 1512, height: 982))
    XCTAssertFalse(session.hasPictureForDisplay(bounds))
    try await picture(1512, 982)
    XCTAssertTrue(session.hasPictureForDisplay(bounds))
    // Host no-op reply (e.g., stale client displayMode) emits no new config; unblock immediately.
    session.clearPendingDisplayChange()
    session.beginDisplayChange(virtualFit: bounds)
    session.confirmDisplayChange(.init(displayMode: "virtual", displayUnchanged: true, ok: true, width: 1512, height: 982))
    XCTAssertTrue(session.hasPictureForDisplay(bounds))
    session.clearPendingDisplayChange()
    try await picture(2560, 1662)
    session.beginDisplayChange(virtualFit: nil)
    session.confirmDisplayChange(.init(displayMode: "shared", displayUnchanged: true, ok: true, width: 1512, height: 982))
    XCTAssertTrue(session.hasPictureForDisplay(bounds))
    session.clearPendingDisplayChange()
    XCTAssertFalse(session.hasActiveDisplayChangeDeadline)
    // Equal-bounds switch (1440×900 virtual → 1440×900 shared) without explicit displayUnchanged must still wait.
    try await picture(1440, 900)
    session.displayMode = "virtual"
    session.beginDisplayChange(virtualFit: nil)
    session.confirmDisplayChange(.init(displayMode: "shared", ok: true, width: 1440, height: 900))
    XCTAssertFalse(session.hasPictureForDisplay(sameAspectBounds))
    try await picture(2880, 1800)
    XCTAssertTrue(session.hasPictureForDisplay(sameAspectBounds))
    session.clearPendingDisplayChange()
    // Syncing an external host mode change updates wantsVirtualDisplay so the mode button stays responsive,
    // while an initial poll matching the current mode keeps wantsVirtualDisplay intact.
    session.wantsVirtualDisplay = true
    session.syncHostDisplayMode("shared")
    XCTAssertTrue(session.wantsVirtualDisplay)
    session.displayMode = "virtual"
    session.syncHostDisplayMode("shared")
    XCTAssertEqual(session.displayMode, "shared")
    XCTAssertFalse(session.wantsVirtualDisplay)
  }

  /// The mode in the subscribe reply decides what Take Control asks for. A wrong
  /// value resizes the display under another viewer.
  @MainActor
  func testStreamStartTakesDisplayModeFromHostReply() throws {
    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    defer {
      service.disconnect(clearCredentials: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    func session(_ platform: String) -> MacDesktopLiveSession {
      let desktop = MachineDisplaySession(
        sessionId: "screen", kind: "physical", label: "Screen", state: "running", platform: platform,
        display: nil, viewOnly: false, locked: false, displayMode: "shared"
      )
      return MachineDesktopPlayerController(
        target: MachineDesktopTarget(host: .init(key: "host"), id: "screen"),
        desktop: desktop, name: "Computer", routingKey: "screen", service: service
      ).session
    }

    // A stale "shared" snapshot joins a display that another viewer made virtual.
    let windows = session("win32")
    XCTAssertFalse(windows.wantsVirtualDisplay)
    windows.joinHostDisplayMode("virtual")
    XCTAssertEqual(windows.displayMode, "virtual")
    XCTAssertTrue(windows.wantsVirtualDisplay)
    // Windows went back to shared while this viewer was paused.
    windows.pause(using: service)
    windows.joinHostDisplayMode("shared")
    XCTAssertEqual(windows.displayMode, "shared")
    XCTAssertFalse(windows.wantsVirtualDisplay)
    // Another viewer made it virtual during a dropped connection.
    windows.markDisconnected(using: service)
    windows.joinHostDisplayMode("virtual")
    XCTAssertTrue(windows.wantsVirtualDisplay)

    // A Mac still offers Virtual Display on the first join of a shared screen.
    let mac = session("darwin")
    mac.joinHostDisplayMode("shared")
    XCTAssertTrue(mac.wantsVirtualDisplay)
    // "Share Screen" stays chosen across a resume, until the display is virtual again.
    mac.wantsVirtualDisplay = false
    mac.pause(using: service)
    mac.joinHostDisplayMode("shared")
    XCTAssertFalse(mac.wantsVirtualDisplay)
    mac.markDisconnected(using: service)
    mac.joinHostDisplayMode("virtual")
    XCTAssertTrue(mac.wantsVirtualDisplay)
  }

  func testBriefInactivePreservesSingleConnectionWithoutReload() {
    var policy = MachineDesktopStreamPolicy()
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .start)
    XCTAssertTrue(policy.streamRunning)

    // Fold/unfold, Control Center, or system sheet transitions briefly through `.inactive`.
    XCTAssertEqual(policy.update(scene: .inactive, route: .projectLink), .none)
    XCTAssertTrue(policy.streamRunning)

    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .none)
    XCTAssertTrue(policy.streamRunning)

    // Repeated redundant notifications stay no-ops.
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .none)
  }

  func testBackgroundPausesStreamAndForegroundResumesOnce() {
    var policy = MachineDesktopStreamPolicy()
    XCTAssertEqual(policy.update(scene: .active, route: .fleet), .start)

    // Entering background via `.inactive` -> `.background` pauses only at `.background`.
    XCTAssertEqual(policy.update(scene: .inactive, route: .fleet), .none)
    XCTAssertEqual(policy.update(scene: .background, route: .fleet), .pauseForBackground)
    XCTAssertFalse(policy.streamRunning)

    // Subsequent disconnected updates while backgrounded are no-ops.
    XCTAssertEqual(policy.update(scene: .background, route: .disconnected), .none)

    // Returning to foreground waits for a live route, then starts once.
    XCTAssertEqual(policy.update(scene: .active, route: .disconnected), .none)
    XCTAssertEqual(policy.update(scene: .active, route: .fleet), .start)
    XCTAssertEqual(policy.update(scene: .active, route: .fleet), .none)
  }

  func testRealDisconnectAndRouteSwitchCleanUpAndRestart() {
    var policy = MachineDesktopStreamPolicy()
    XCTAssertEqual(policy.update(scene: .active, route: .fleet), .start)

    // Real disconnect tears down local stream state; reconnect restarts cleanly.
    XCTAssertEqual(policy.update(scene: .active, route: .disconnected), .handleDisconnect)
    XCTAssertFalse(policy.streamRunning)
    XCTAssertEqual(policy.update(scene: .active, route: .disconnected), .none)
    XCTAssertEqual(policy.update(scene: .active, route: .fleet), .start)

    // Promotion from fleet socket to project socket restarts on the new transport.
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .restartForRouteChange)
    XCTAssertTrue(policy.streamRunning)
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .none)
  }

  func testTeardownBlocksLaterLifecycleEventsUntilReattached() {
    var policy = MachineDesktopStreamPolicy()
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .start)
    XCTAssertTrue(policy.teardown())
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .none)
    XCTAssertEqual(policy.update(scene: .background, route: .disconnected), .none)

    policy.resetForAttach()
    XCTAssertEqual(policy.update(scene: .active, route: .projectLink), .start)
  }

  func testExplicitCloseOfTemporaryDisplayVsBackgroundVsSwitchDisplay() {
    let openWindows = [
      MachineDesktopWindowInfo(id: 1, appName: "Safari", title: "Docs"),
      MachineDesktopWindowInfo(id: 2, appName: "Terminal", title: "zsh"),
    ]

    // Backgrounding never ends a temporary display.
    XCTAssertEqual(
      MachineDesktopClosePolicy.decide(isPrivate: true, intent: .background, hostConnected: true, windows: []),
      .leaveViewerOnly
    )

    // Explicit close on a temporary display confirms even when the window snapshot is empty,
    // because a window can open after the snapshot or an app can hold unsaved work.
    let emptySnapshot = MachineDesktopClosePolicy.decide(
      isPrivate: true, intent: .explicitClose, hostConnected: true, windows: []
    )
    if case .confirmUnsavedWork(let prompt) = emptySnapshot {
      XCTAssertEqual(prompt.openApps, [])
      XCTAssertEqual(prompt.endActionTitle, "End display")
      XCTAssertEqual(prompt.keepRunningActionTitle, "Keep running")
    } else {
      XCTFail("Expected unsaved-work confirmation even when window snapshot is empty, got \(emptySnapshot)")
    }

    // Explicit close with open windows protects unsaved work with clear actions.
    let withOpenApps = MachineDesktopClosePolicy.decide(
      isPrivate: true, intent: .explicitClose, hostConnected: true, windows: openWindows
    )
    if case .confirmUnsavedWork(let prompt) = withOpenApps {
      XCTAssertEqual(prompt.openApps, ["Safari", "Terminal"])
      XCTAssertNotNil(prompt.keepRunningActionTitle)
    } else {
      XCTFail("Expected unsaved-work confirmation when windows are open, got \(withOpenApps)")
    }

    // Unknown window list (timeout/error) also confirms rather than silently discarding work.
    let unknownWindows = MachineDesktopClosePolicy.decide(
      isPrivate: true, intent: .explicitClose, hostConnected: true, windows: nil
    )
    if case .confirmUnsavedWork(let prompt) = unknownWindows {
      XCTAssertNotNil(prompt.keepRunningActionTitle)
    } else {
      XCTFail("Expected unsaved-work confirmation when windows are unknown, got \(unknownWindows)")
    }

    // Offline explicit close never traps the viewer.
    XCTAssertEqual(
      MachineDesktopClosePolicy.decide(isPrivate: true, intent: .explicitClose, hostConnected: false, windows: nil),
      .leaveViewerOnly
    )

    // Explicit close on a physical share only leaves this viewer.
    XCTAssertEqual(
      MachineDesktopClosePolicy.decide(isPrivate: false, intent: .explicitClose, hostConnected: true, windows: []),
      .leaveViewerOnly
    )
  }
}
