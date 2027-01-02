import Network
import XCTest
@testable import ADE

/// Regressions for the account-connect deadlock and the machine-switch
/// lifecycle. Both were reported from the field: a phone that could reach a Mac
/// perfectly well (socket up, challenge passed, `hello_ok` received) still
/// refused to connect, and choosing a second machine cost the user the machine
/// they were already on.
final class SyncAccountConnectRecoveryTests: XCTestCase {

  // MARK: - One account pairing per computer

  /// The project's auto-pairing and a launch's pairing of one new computer
  /// raced: the relay lets one dial per computer through, so the second timed
  /// out while the first won. One key runs once; a caller that arrives
  /// meanwhile gets the same answer, and a later call runs again.
  @MainActor
  func testPairingsOfOneComputerShareOneRun() async {
    @MainActor final class Probe {
      var runs = 0
      var release: CheckedContinuation<Void, Never>?
      var secondCalled = false
    }
    let flight = KeyedSingleFlight<String>()
    let probe = Probe()
    let first = Task { @MainActor in
      await flight.run("machine-a") {
        probe.runs += 1
        await withCheckedContinuation { probe.release = $0 }
        return "fleet-key-\(probe.runs)"
      }
    }
    while probe.release == nil { await Task.yield() }
    let second = Task { @MainActor in
      // `run` finds the run in flight before its first suspension.
      probe.secondCalled = true
      return await flight.run("machine-a") {
        probe.runs += 1
        return "fleet-key-\(probe.runs)"
      }
    }
    while !probe.secondCalled { await Task.yield() }
    // Another computer is not held up by the pairing in flight.
    let other = await flight.run("machine-b") { "other-key" }
    XCTAssertEqual(other.value, "other-key")
    XCTAssertFalse(other.joined)
    probe.release?.resume()
    let a = await first.value
    let b = await second.value
    XCTAssertEqual(probe.runs, 1)
    XCTAssertEqual(a.value, "fleet-key-1")
    XCTAssertEqual(b.value, "fleet-key-1")
    XCTAssertFalse(a.joined)
    XCTAssertTrue(b.joined)
    let later = await flight.run("machine-a") {
      probe.runs += 1
      return "fleet-key-\(probe.runs)"
    }
    XCTAssertEqual(later.value, "fleet-key-2")
    XCTAssertFalse(later.joined)
  }

  // MARK: - syncResolveAccountHelloPairedSecret

  /// The bug: a host that reuses an existing pairing OMITS `accountPairing`
  /// from `hello_ok` rather than reissuing one. iOS treated that as fatal, so a
  /// phone holding a perfectly good secret was told to go remove itself from
  /// the Mac. The web client has always fallen back here.
  func testOmittedAccountPairingFallsBackToStoredSecret() {
    let secret = syncResolveAccountHelloPairedSecret(
      payload: ["brain": ["deviceId": "host-1"]],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    )
    XCTAssertEqual(secret, "stored-secret")
  }

  func testOmittedAccountPairingWithNoStoredSecretIsRejected() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: ["brain": ["deviceId": "host-1"]],
      expectedDeviceId: "phone-1",
      storedSecret: nil
    ))
  }

  func testOmittedAccountPairingTreatsBlankStoredSecretAsAbsent() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: [:],
      expectedDeviceId: "phone-1",
      storedSecret: "   "
    ))
  }

  func testPresentAccountPairingWins() {
    let secret = syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": ["deviceId": "phone-1", "secret": "fresh-secret"]],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    )
    XCTAssertEqual(secret, "fresh-secret")
  }

  /// The safety half of the fallback: a host that DID answer, with something
  /// that is not for this device, must never be quietly papered over with a
  /// stored credential.
  func testPresentAccountPairingForAnotherDeviceIsRejectedDespiteStoredSecret() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": ["deviceId": "someone-else", "secret": "fresh-secret"]],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    ))
  }

  func testPresentAccountPairingWithEmptySecretIsRejected() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": ["deviceId": "phone-1", "secret": ""]],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    ))
  }

  /// An explicit null is a response, not an omission — only a missing key means
  /// "keep what you have".
  func testExplicitNullAccountPairingIsRejected() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": NSNull()],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    ))
  }

  func testMalformedAccountPairingIsRejected() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": "not-an-object"],
      expectedDeviceId: "phone-1",
      storedSecret: "stored-secret"
    ))
  }

  func testBlankExpectedDeviceIdIsRejected() {
    XCTAssertNil(syncResolveAccountHelloPairedSecret(
      payload: [:],
      expectedDeviceId: "  ",
      storedSecret: "stored-secret"
    ))
  }

  func testDeviceIdComparisonIgnoresSurroundingWhitespace() {
    let secret = syncResolveAccountHelloPairedSecret(
      payload: ["accountPairing": ["deviceId": " phone-1 ", "secret": " fresh-secret "]],
      expectedDeviceId: "phone-1",
      storedSecret: nil
    )
    XCTAssertEqual(secret, "fresh-secret")
  }

  // MARK: - race-exhausted pairing invalidation

  func testSingleAmbiguousPairingRejectionDoesNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 1
    ))
  }

  func testTwoAmbiguousPairingRejectionsFromTheSameHostDropSavedPairing() {
    XCTAssertTrue(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 2
    ))
  }

  func testIncompleteRaceDoesNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 3
    ))
  }

  func testTimeoutAmongHopsDoesNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
        nil,
      ],
      startedCandidateCount: 3
    ))
  }

  func testTwoAmbiguousPairingRejectionsStillDropWhenSavedHostIdentityIsStale() {
    XCTAssertTrue(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 3
    ))
  }

  func testMixedRespondingHostsDoNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-a",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-b",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 2
    ))
  }

  func testAttributedPairingRejectionDropsSavedPairingOnItsOwn() {
    XCTAssertTrue(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-saved",
          isAmbiguous: false
        ),
      ],
      startedCandidateCount: 1
    ))
  }

  func testAttributedAndAmbiguousPairingRejectionsFromDifferentHostsDoNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-saved",
          isAmbiguous: false
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-stranger",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 2
    ))
  }

  func testStartedHopsConsensusDropsSavedPairingWhenLaterCandidatesNeverRan() {
    XCTAssertTrue(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 3
    ))
  }

  func testNonPairingFailuresDoNotDropSavedPairing() {
    XCTAssertFalse(syncShouldInvalidateSavedPairingAfterRace(
      hopOutcomes: [
        SyncRacePairingFailure(
          code: "repair_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
        SyncRacePairingFailure(
          code: "host_update_required",
          respondingHostIdentity: "host-live",
          isAmbiguous: true
        ),
      ],
      startedCandidateCount: 2
    ))
  }

  // MARK: - syncConnectReachedTarget

  func testReachedTargetWhenAttachedToTheRequestedMachine() {
    XCTAssertTrue(syncConnectReachedTarget(
      isAttached: true,
      attachedStorageKey: "machine:host-1",
      targetStorageKey: "machine:host-1"
    ))
  }

  func testDidNotReachTargetWhenAttachedElsewhere() {
    XCTAssertFalse(syncConnectReachedTarget(
      isAttached: true,
      attachedStorageKey: "machine:host-2",
      targetStorageKey: "machine:host-1"
    ))
  }

  /// The regression: storage keys are optional and two nils compare equal, so
  /// a direct comparison claimed success for whatever machine happened to be
  /// attached — and suppressed the restore that should have followed.
  func testUncomputableKeysAreNotProofOfReachingTheTarget() {
    XCTAssertFalse(syncConnectReachedTarget(
      isAttached: true,
      attachedStorageKey: nil,
      targetStorageKey: nil
    ))
  }

  func testNotAttachedIsNeverReachingTheTarget() {
    XCTAssertFalse(syncConnectReachedTarget(
      isAttached: false,
      attachedStorageKey: "machine:host-1",
      targetStorageKey: "machine:host-1"
    ))
  }

  // MARK: - syncHubTransitionIsOwed

  /// The regression: every switch path calls `saveProfile(target)` before the
  /// hello lands, and `saveProfile` overwrites `activeProjectHostIdentity` with
  /// the target's identity. Comparing against that field compares B to B, so
  /// the Hub transition never fired and the user was left inside the previous
  /// machine's project while attached to a host that has never heard of it.
  func testTransitionIsOwedWhenTheBaselineMachineDiffersFromTheIncomingOne() {
    XCTAssertTrue(syncHubTransitionIsOwed(
      baselineHostIdentity: "studio",
      incomingHostIdentity: "macbook",
      hasActiveProject: true
    ))
  }

  /// The exact shape of the bug: a stale baseline that already equals the
  /// incoming machine must not be what the decision reads.
  func testTransitionIsNotOwedWhenReconnectingToTheSameMachine() {
    XCTAssertFalse(syncHubTransitionIsOwed(
      baselineHostIdentity: "studio",
      incomingHostIdentity: "studio",
      hasActiveProject: true
    ))
  }

  func testTransitionIsNotOwedWithNoProjectOpen() {
    XCTAssertFalse(syncHubTransitionIsOwed(
      baselineHostIdentity: "studio",
      incomingHostIdentity: "macbook",
      hasActiveProject: false
    ))
  }

  /// A first-ever connection has no baseline; there is no project to strand.
  func testTransitionIsOwedWhenThereIsNoBaselineButAProjectIsOpen() {
    XCTAssertTrue(syncHubTransitionIsOwed(
      baselineHostIdentity: nil,
      incomingHostIdentity: "macbook",
      hasActiveProject: true
    ))
  }

  func testTransitionIsNotOwedWithoutAnIncomingIdentity() {
    XCTAssertFalse(syncHubTransitionIsOwed(
      baselineHostIdentity: "studio",
      incomingHostIdentity: nil,
      hasActiveProject: true
    ))
  }

  // MARK: - syncAccountMachineNavigationIsCurrent

  /// The gate is attachment, not hydration progress. `hello_ok` publishes
  /// `.connected` before initial hydration finishes, so a link tapped during
  /// hydration must read as "already on this machine" — the earlier bug here
  /// re-paired to the machine we were already talking to, tearing down a
  /// healthy connection.
  func testConnectedCountsAsAttachedToTheTargetMachine() {
    XCTAssertTrue(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: "host-1",
      activeHostIdentity: "host-1",
      connectionState: .connected
    ))
  }

  func testAttachedToADifferentMachineIsNotCurrent() {
    XCTAssertFalse(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: "host-2",
      activeHostIdentity: "host-1",
      connectionState: .connected
    ))
  }

  /// Still-connecting is not attached: the navigation must wait for, or force,
  /// a real machine transition rather than assume one.
  func testConnectingIsNotCurrent() {
    XCTAssertFalse(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: "host-1",
      activeHostIdentity: "host-1",
      connectionState: .connecting
    ))
  }

  func testDisconnectedIsNotCurrent() {
    XCTAssertFalse(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: "host-1",
      activeHostIdentity: "host-1",
      connectionState: .disconnected
    ))
  }

  func testMissingIdentitiesAreNotCurrent() {
    XCTAssertFalse(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: nil,
      activeHostIdentity: "host-1",
      connectionState: .connected
    ))
    XCTAssertFalse(syncAccountMachineNavigationIsCurrent(
      targetDeviceId: "host-1",
      activeHostIdentity: "   ",
      connectionState: .connected
    ))
  }

  // MARK: - syncNavigationMachineKey

  /// The field report: a lock-screen tap opened a MacBook chat while the phone
  /// was attached to a Mac Studio, and the UI said "Connected" over the top of
  /// it. The widget's machine-local path minted `ade://session/<id>` with no
  /// machine key, and the guard read "no key" as "the attached machine is
  /// fine". These four cases pin the replacement rule.

  func testLinkThatNamesAMachineIsTakenAtItsWord() {
    // Even when the session's owner is known to be elsewhere, an explicit key
    // wins: the link is the more specific statement.
    XCTAssertEqual(
      syncNavigationMachineKey(
        rawMachineKey: "studio",
        sessionId: "session-1",
        attentionItems: [Self.attentionItem(sessionId: "session-1", accountMachineKey: "macbook")],
        workspaceSnapshot: nil
      ),
      "studio"
    )
  }

  func testLegacyLinkResolvesItsOwnerFromTheAccountFeed() {
    // The account feed spans every signed-in machine, so it is the only source
    // that can name a machine this phone is NOT attached to.
    XCTAssertEqual(
      syncNavigationMachineKey(
        rawMachineKey: nil,
        sessionId: "session-1",
        attentionItems: [
          Self.attentionItem(sessionId: "session-other", accountMachineKey: "studio"),
          Self.attentionItem(sessionId: "session-1", accountMachineKey: "macbook"),
        ],
        workspaceSnapshot: Self.workspaceSnapshot(machineId: "studio", sessionIds: [])
      ),
      "macbook"
    )
  }

  /// Backward compatibility, and it is a hard requirement: links minted by
  /// builds already installed carry no key at all. When nothing local knows who
  /// owns the session, nil means "the attached machine is fine" and the tap
  /// keeps working exactly as it did.
  func testLegacyLinkWithAnUnknownOwnerFallsBackToTheAttachedMachine() {
    XCTAssertNil(syncNavigationMachineKey(
      rawMachineKey: nil,
      sessionId: "session-unknown",
      attentionItems: [Self.attentionItem(sessionId: "session-1", accountMachineKey: "macbook")],
      workspaceSnapshot: Self.workspaceSnapshot(machineId: "studio", sessionIds: ["session-1"])
    ))
    // No session id at all — a workspace or PR link — is unchanged too.
    XCTAssertNil(syncNavigationMachineKey(
      rawMachineKey: nil,
      sessionId: nil,
      attentionItems: [Self.attentionItem(sessionId: "session-1", accountMachineKey: "macbook")],
      workspaceSnapshot: Self.workspaceSnapshot(machineId: "studio", sessionIds: ["session-1"])
    ))
  }

  /// The machine-local snapshot is the fallback source and can only ever
  /// confirm the machine it was written for — which is the right answer for a
  /// legacy link that really is local.
  func testLegacyLinkForALocalSessionResolvesToTheSnapshotMachine() {
    XCTAssertEqual(
      syncNavigationMachineKey(
        rawMachineKey: nil,
        sessionId: "session-1",
        attentionItems: [],
        workspaceSnapshot: Self.workspaceSnapshot(machineId: "studio", sessionIds: ["session-1"])
      ),
      "studio"
    )
  }

  func testBlankMachineKeyIsTreatedAsAbsent() {
    XCTAssertEqual(
      syncNavigationMachineKey(
        rawMachineKey: "   ",
        sessionId: "session-1",
        attentionItems: [Self.attentionItem(sessionId: "session-1", accountMachineKey: "macbook")],
        workspaceSnapshot: nil
      ),
      "macbook"
    )
  }

  /// An account row that has no canonical key yet must not shadow the local
  /// snapshot, which may still know the answer.
  func testAttentionRowWithoutAKeyFallsThroughToTheSnapshot() {
    XCTAssertEqual(
      syncNavigationMachineKey(
        rawMachineKey: nil,
        sessionId: "session-1",
        attentionItems: [Self.attentionItem(sessionId: "session-1", accountMachineKey: nil)],
        workspaceSnapshot: Self.workspaceSnapshot(machineId: "studio", sessionIds: ["session-1"])
      ),
      "studio"
    )
  }

  // MARK: - Machine-scoped session links

  /// The contract the widget's machine-local path now depends on. It used to
  /// hand-roll `ade://session/<id>` itself, which is how it missed the query
  /// item the account path had gained; it goes through this builder now, so
  /// this is where the shape is pinned.
  ///
  /// `LockScreenPriorityStatus` itself is compiled only into the widget target,
  /// so this covers the builder rather than the caller.
  func testSessionLinkCarriesItsOwningMachine() {
    let url = AccountAttentionDestination
      .session(sessionId: "session-1", itemId: nil, eventId: nil)
      .deepLinkURL(accountMachineKey: "studio")
    XCTAssertEqual(
      url?.absoluteString,
      "ade://session/session-1?accountMachineKey=studio"
    )
  }

  func testSessionLinkWithoutAnOwnerStaysLegacyShaped() {
    let url = AccountAttentionDestination
      .session(sessionId: "session-1", itemId: nil, eventId: nil)
      .deepLinkURL(accountMachineKey: nil)
    XCTAssertEqual(url?.absoluteString, "ade://session/session-1")
  }

  /// The snapshot path builds compact PR links (`ade://pr/<n>`) with no repo
  /// slug; scoping them must not change that shape.
  func testCompactPrLinkCarriesItsOwningMachine() {
    let url = AccountAttentionDestination
      .pullRequest(
        prId: nil,
        repoOwner: nil,
        repoName: nil,
        number: 97,
        tab: "overview",
        eventId: nil
      )
      .deepLinkURL(accountMachineKey: "studio")
    XCTAssertEqual(url?.absoluteString, "ade://pr/97?accountMachineKey=studio")
  }

  // MARK: - Power decoding and row copy

  func testDirectoryPowerFieldsDecode() throws {
    let machine = try Self.decodeMachine("""
    {
      "machineKey": "mbp",
      "name": "MacBook Pro (97)",
      "power": {"batteryPercent": 82, "charging": false, "onExternalPower": false},
      "sleepState": "asleep",
      "sleepStateAt": 1750000000000,
      "online": true
    }
    """)
    XCTAssertEqual(machine.power?.batteryPercent, 82)
    XCTAssertEqual(machine.sleepState, .asleep)
    XCTAssertEqual(machine.sleepStateAt, 1_750_000_000_000)
  }

  /// Older hosts send none of it, and a sleep word this build has never heard
  /// of must not fail the roster and take a working machine off the list.
  func testMachineWithoutPowerFieldsStillDecodes() throws {
    let machine = try Self.decodeMachine("""
    {"machineKey": "old", "name": "windows", "online": true, "sleepState": "hibernating"}
    """)
    XCTAssertNil(machine.power)
    XCTAssertNil(machine.sleepState)
    XCTAssertNil(machine.sleepStateAt)
  }

  // MARK: - Honest failure cause

  /// "Relay accepted the connection but its secure bridge was not ready in
  /// time" is true and useless: the bridge was not ready because the machine
  /// was still waking. It sent the user looking at ADE's cloud for a closed lid.
  func testASleepingMachineIsNeverBlamedOnTheRelay() {
    let relayMessage = "Relay accepted the connection but its secure bridge was not ready in time."
    XCTAssertEqual(
      syncConnectFailureMessage(wasWakingMachine: true, transportMessage: relayMessage),
      "It didn\u{2019}t wake up in time."
    )
    XCTAssertEqual(
      syncConnectFailureMessage(wasWakingMachine: false, transportMessage: relayMessage),
      relayMessage
    )
  }

  /// The inverse mistake: the wake blame was applied to EVERY error in the
  /// adoption catch, so a wrong PIN on a sleeping Mac read "It didn't wake up
  /// in time." while the same block offered the PIN sheet.
  func testHostNamedFailuresAreNeverReportedAsAFailedWake() {
    for code in [SyncPairingFailureCode.invalidPin, .pinNotSet, .other("account_mismatch")] {
      XCTAssertEqual(
        syncConnectFailureMessage(
          wasWakingMachine: true,
          transportMessage: "Incorrect PIN.",
          pairingFailure: code
        ),
        "Incorrect PIN."
      )
      // And it must not leave the card saying the machine is asleep either.
      XCTAssertFalse(
        syncConnectFailureBlamesSleep(wasWakingMachine: true, pairingFailure: code)
      )
    }
    XCTAssertTrue(
      syncConnectFailureBlamesSleep(wasWakingMachine: true, pairingFailure: nil)
    )
    XCTAssertFalse(
      syncConnectFailureBlamesSleep(wasWakingMachine: false, pairingFailure: nil)
    )
  }

  // MARK: - The card names, and wakes, one machine

  /// The bug: `restorePreviousConnection` repoints the attempt at the fallback
  /// and clears the wake flag, but leaves `lastConnectAttemptFailure` standing
  /// — so the card read "MacBook Pro is waking up" while it dialled the Studio.
  func testRestoreIsNeverReportedAsTheFailedMachineWakingUp() {
    let failure = SyncConnectAttemptFailure(
      message: "It\u{2019}s asleep.",
      machineName: "MacBook Pro (97)",
      machineIdentity: "device-macbook",
      machineWasAsleep: true
    )
    XCTAssertNil(syncAsleepCardSubject(
      transport: .connecting,
      attemptIsWakingMachine: false,
      attemptMachineName: "Arul's Mac Studio",
      attemptMachineIdentity: "device-studio",
      failure: failure
    ))
    // A genuine wake in flight still owns the card, and names its own target.
    let waking = syncAsleepCardSubject(
      transport: .connecting,
      attemptIsWakingMachine: true,
      attemptMachineName: "MacBook Pro (97)",
      attemptMachineIdentity: "device-macbook",
      failure: nil
    )
    XCTAssertEqual(waking?.name, "MacBook Pro (97)")
    XCTAssertEqual(waking?.identity, "device-macbook")
  }

  /// Identity beats name, because two Macs in one account can share a name.
  func testFailureResolvesItsMachineByIdentityFirst() throws {
    let macbook = try Self.decodeMachine("""
    {"machineKey": "mbp", "name": "MacBook Pro", "deviceId": "device-macbook", "online": false}
    """)
    let twin = try Self.decodeMachine("""
    {"machineKey": "mbp-2", "name": "MacBook Pro", "deviceId": "device-twin", "online": true}
    """)
    let failure = SyncConnectAttemptFailure(
      message: "It\u{2019}s asleep.",
      machineName: "MacBook Pro",
      machineIdentity: "device-macbook",
      machineWasAsleep: true
    )
    XCTAssertEqual(
      syncConnectAttemptFailureMachine(failure, in: [twin, macbook])?.machineKey,
      "mbp"
    )
    // With no identity the name is all there is, and the first match stands.
    let nameOnly = SyncConnectAttemptFailure(
      message: "It\u{2019}s asleep.",
      machineName: "MacBook Pro",
      machineWasAsleep: true
    )
    XCTAssertEqual(
      syncConnectAttemptFailureMachine(nameOnly, in: [twin, macbook])?.machineKey,
      "mbp-2"
    )
  }

  // MARK: - Cold-launch restore is not a machine transition

  /// The bug: `.task(id:)` fires for the request `SyncService.init` mints for
  /// session restore, which names no machine — so owner resolution ran on every
  /// cold launch and turned a plain relaunch into a machine transition, before
  /// Clerk had restored and before the launch reconnect had started.
  func testColdLaunchRestoreDoesNotResolveAnOwningMachine() {
    let restored = WorkSessionNavigationRequest(sessionId: "session-1")
    XCTAssertEqual(restored.origin, .inApp)
    XCTAssertNil(restored.ownerResolutionSessionId)
  }

  /// The half that must keep working: a widget or notification link carries no
  /// machine key and depends entirely on the session-id lookup.
  func testExternalLinksStillResolveTheirOwningMachine() {
    let link = WorkSessionNavigationRequest(sessionId: "session-1", origin: .external)
    XCTAssertEqual(link.ownerResolutionSessionId, "session-1")
    // An explicit key is unaffected either way — it is taken at its word.
    let keyed = WorkSessionNavigationRequest(
      sessionId: "session-1",
      accountMachineKey: "studio",
      origin: .external
    )
    XCTAssertEqual(keyed.accountMachineKey, "studio")
  }

  // MARK: - Wake budget

  /// A MacBook waking from clamshell sleep was measured at 16s from the first
  /// dial to a usable relay bridge. Under the standard 10s budget a sleeping
  /// Mac could never be reached on the first tap.
  func testWakeBudgetCoversAMeasuredSixteenSecondWake() {
    let measuredWakeNanoseconds: UInt64 = 16_000_000_000
    XCTAssertGreaterThan(
      SyncConnectionRaceBudget.wakingMachine.overallNanoseconds,
      measuredWakeNanoseconds
    )
    XCTAssertGreaterThan(
      SyncConnectionRaceBudget.wakingMachine.relayReadyAfterAcceptedNanoseconds,
      measuredWakeNanoseconds
    )
    XCTAssertLessThan(
      SyncConnectionRaceBudget.standard.overallNanoseconds,
      measuredWakeNanoseconds
    )
  }

  /// Every waiting state is bounded, and the relay window has to expire inside
  /// the race so the endpoint records its own failure.
  func testEveryWakeDeadlineIsBoundedAndOrdered() {
    for budget in [SyncConnectionRaceBudget.standard, .wakingMachine] {
      XCTAssertGreaterThan(budget.overallNanoseconds, 0)
      XCTAssertLessThan(
        budget.relayReadyAfterAcceptedNanoseconds,
        budget.overallNanoseconds,
        "a relay that never bridges has to fail inside the race"
      )
    }
    XCTAssertEqual(SyncConnectionRaceBudget.forAttempt(wakingMachine: true), .wakingMachine)
    XCTAssertEqual(SyncConnectionRaceBudget.forAttempt(wakingMachine: false), .standard)
  }

  func testRelayNegotiationUsesTheAttemptBudget() {
    var waking = SyncRelayReadyNegotiation(budget: .wakingMachine)
    // Before `accepted` the window is the same either way: it only covers the
    // WebSocket upgrade, which a sleeping machine plays no part in.
    XCTAssertEqual(
      waking.phaseBudgetNanoseconds,
      SyncConnectionRaceTiming.relayAcceptedNegotiationNanoseconds
    )
    XCTAssertEqual(waking.receive(.accepted), .interceptedWaiting)
    XCTAssertEqual(
      waking.phaseBudgetNanoseconds,
      SyncConnectionRaceTiming.wakeRelayReadyAfterAcceptedNanoseconds
    )

    var standard = SyncRelayReadyNegotiation()
    XCTAssertEqual(standard.receive(.accepted), .interceptedWaiting)
    XCTAssertEqual(
      standard.phaseBudgetNanoseconds,
      SyncConnectionRaceTiming.relayReadyAfterAcceptedNanoseconds
    )
  }

  // MARK: - Stage label handoff

  /// Both wake decisions read `lastSeenAt` off a directory record, and both
  /// hand-rolled the millisecond conversion — skipping the finite/non-negative
  /// guard the shared helper exists to apply. A nonsense stamp has to read as
  /// no stamp, not as a Date built from NaN.
  func testDirectoryEpochStampsGoThroughTheGuardedHelper() {
    XCTAssertNil(machineLastSeenDate(epochMilliseconds: nil))
    XCTAssertNil(machineLastSeenDate(epochMilliseconds: -1))
    XCTAssertNil(machineLastSeenDate(epochMilliseconds: .nan))
    XCTAssertNil(machineLastSeenDate(epochMilliseconds: .infinity))
    XCTAssertEqual(
      machineLastSeenDate(epochMilliseconds: 1_700_000_000_000),
      Date(timeIntervalSince1970: 1_700_000_000)
    )
    // A guarded stamp reads exactly as an absent one, which is the property the
    // two wake call sites now inherit.
    XCTAssertEqual(
      syncMachineWakeNeed(
        online: false,
        lastSeenAt: machineLastSeenDate(epochMilliseconds: .nan),
        sleepState: nil
      ),
      syncMachineWakeNeed(online: false, lastSeenAt: nil, sleepState: nil)
    )
  }

  // MARK: - A machine waking up is not the work opening

  /// A machine that is still asleep keeps its claim: retirement is evidence
  /// driven, not a timer.
  @MainActor
  func testSleepClaimSurvivesWhileTheMachineIsStillAsleep() async throws {
    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    defer {
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }

    let freshStamp = Int(Date().timeIntervalSince1970 * 1000)
    let asleep = try Self.decodeMachine("""
    {"machineKey": "mbp", "name": "MacBook Pro", "deviceId": "device-macbook",
     "online": false, "sleepState": "asleep", "sleepStateAt": \(freshStamp)}
    """)
    service.setLastConnectAttemptFailureForTesting(SyncConnectAttemptFailure(
      message: "It didn\u{2019}t wake up in time.",
      machineName: "MacBook Pro",
      machineIdentity: "device-macbook",
      machineWasAsleep: true
    ))
    service.retireStaleSleepFailure(machines: [asleep])
    XCTAssertTrue(service.lastConnectAttemptFailure?.machineWasAsleep ?? false)
  }

  // MARK: - A project switch on the open socket

  /// One machine serves one project database at a time, and each counts its own
  /// versions. The phone must never record one database's version as another's:
  /// the host would skip, or replay, that project's history.
  @MainActor
  func testProjectHostChangeRebindsTheCursorAndFallsBackToReconnect() async throws {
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
    func project(_ id: String) -> MobileProjectSummary {
      MobileProjectSummary(
        id: id, displayName: id, rootPath: "/tmp/\(id)", laneCount: 0, isAvailable: true, isCached: false
      )
    }
    let features: [String: Any] = [
      "projectSwitchInPlaceV1": true,
      "projectCatalog": ["enabled": true],
      "changesetAck": ["enabled": true],
    ]
    @MainActor func connect(_ service: SyncService) throws {
      service.beginOutboundEnvelopeCaptureForTesting()
      service.configureConnectedTransportForTesting()
      try service.applyHelloPayloadForTesting([
        "brain": ["deviceId": "switch-host", "deviceName": "Mac"],
        "serverDbSiteId": "site-a", "serverDbVersion": 100, "features": features,
      ])
      service.seedRemoteProjectCatalogForTesting([project("project-a"), project("project-b")])
      service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/project-a")
    }
    func batch(_ id: String, site: String, from: Int, to: Int) async throws {
      try await service.receiveEnvelopeForTesting(type: "changeset_batch", payload: [
        "batchId": id, "reason": "catchup", "fromDbVersion": from, "toDbVersion": to,
        "changes": [Any](), "serverDbSiteId": site,
      ])
    }
    func hostChanged(to id: String, site: String, requestId: String? = nil) async throws {
      try await service.receiveEnvelopeForTesting(type: "project_host_changed", requestId: requestId, payload: [
        "projectId": id, "rootPath": "/tmp/\(id)",
        "serverDbSiteId": site, "serverDbVersion": 100, "features": features,
      ])
    }
    /// Asks for `id` and has the host accept; returns the switch and its request id.
    @MainActor func acceptedSwitch(
      _ service: SyncService, to id: String
    ) async throws -> (task: Task<Void, Error>, requestId: String) {
      let known = Set(service.capturedOutboundRequestIdsForTesting(type: "project_switch_request"))
      let task = Task { @MainActor in
        try await service.switchToDesktopProjectForTesting(project(id), rootPath: "/tmp/\(id)")
      }
      var sent: String?
      while sent == nil {
        await Task.yield()
        sent = service.capturedOutboundRequestIdsForTesting(type: "project_switch_request")
          .first { !known.contains($0) }
      }
      let requestId = try XCTUnwrap(sent)
      try await service.receiveEnvelopeForTesting(
        type: "project_switch_result", requestId: requestId, payload: ["ok": true]
      )
      return (task, requestId)
    }

    try connect(service)
    try await batch("a-1", site: "site-a", from: 0, to: 5)
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 5)

    // Another device moves the machine to project B.
    try await hostChanged(to: "project-b", site: "site-b")
    XCTAssertEqual(service.activeProjectId, "project-a", "The phone stays on the project the person chose.")
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 0)
    try await batch("a-late", site: "site-a", from: 5, to: 90)
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 0)
    XCTAssertFalse(service.capturedOutboundRequestIdsForTesting(type: "changeset_ack").contains("a-late"))
    try await batch("b-1", site: "site-b", from: 0, to: 40)
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 40)
    XCTAssertEqual(service.capturedOutboundProjectIdForTesting(requestId: "b-1"), "project-b")

    // The machine comes back: project A resumes at its own cursor.
    try await hostChanged(to: "project-a", site: "site-a")
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 5)

    // This phone switches, and keeps its socket.
    let socketGeneration = service.connectionGenerationForTesting()
    let landed = try await acceptedSwitch(service, to: "project-b")
    XCTAssertEqual(
      service.capturedProjectSwitchCursorsForTesting(requestId: landed.requestId),
      ["site-a": 5, "site-b": 40]
    )
    try await hostChanged(to: "project-b", site: "site-b")
    try await landed.task.value
    XCTAssertEqual(service.connectionGenerationForTesting(), socketGeneration)
    XCTAssertEqual(service.activeProjectId, "project-b")
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), 40)

    // The host accepted but still serves the old project: reconnect.
    let refused = try await acceptedSwitch(service, to: "project-a")
    try await hostChanged(to: "project-b", site: "site-b", requestId: refused.requestId)
    try await refused.task.value
    XCTAssertNotEqual(service.connectionGenerationForTesting(), socketGeneration)

    // The host never names itself: reconnect. A fresh service, since the one
    // above is reconnecting.
    let (silentService, silentDatabase, silentURL) = try makeService()
    defer {
      silentService.endOutboundEnvelopeCaptureForTesting()
      silentService.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      silentDatabase.close()
      try? FileManager.default.removeItem(at: silentURL)
    }
    try connect(silentService)
    silentService.projectHostChangeTimeoutNanoseconds = 0
    let silentGeneration = silentService.connectionGenerationForTesting()
    let silent = try await acceptedSwitch(silentService, to: "project-b")
    try await silent.task.value
    XCTAssertNotEqual(silentService.connectionGenerationForTesting(), silentGeneration)
  }

  // MARK: - A swept port learns who answers before any credential

  @MainActor
  private func makeService() throws -> (SyncService, DatabaseService, URL) {
    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    return (SyncService(database: database), database, baseURL)
  }

  @MainActor
  func testSweptPortProbeDecidesBeforeAnyCredential() async throws {
    let cases: [(name: String, answeringHost: String?, passes: Bool)] = [
      ("another ADE", "another-host", false),
      ("the paired computer", "paired-host", true),
      ("a host that names no one", nil, false),
    ]
    for testCase in cases {
      let host = try CandidateTestHost { hello in
        var error: [String: Any] = ["code": "auth_failed", "message": "Sync authentication failed."]
        if let id = testCase.answeringHost { error["host"] = ["deviceId": id, "name": "Test"] }
        return ("hello_error", error)
      }
      try await host.start()
      defer { host.stop() }
      let (service, database, baseURL) = try makeService()
      defer {
        service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
        database.close()
        try? FileManager.default.removeItem(at: baseURL)
      }

      var thrown: Error?
      do {
        try await service.requireSweptCandidateIdentity(
          url: try XCTUnwrap(URL(string: "ws://127.0.0.1:\(host.port)")),
          expectedHostIdentity: "paired-host",
          connectionAttempt: SyncConnectionAttemptMetadata(id: "attempt", startedAtMilliseconds: 0),
          fleetDial: nil
        )
      } catch {
        thrown = error
      }

      // A timeout opening the socket precedes the identity check. Report
      // which steps reached the loopback fixture without logging any headers.
      let diagnostic = "\(testCase.name) (\(host.progress))"
      if testCase.passes {
        XCTAssertNil(thrown, diagnostic)
      } else {
        let error = try XCTUnwrap(thrown as NSError?, diagnostic)
        XCTAssertEqual(error.code, 37, diagnostic)
        // A refused candidate is not a pairing rejection: the pairing stays,
        // and the race goes on with the other candidates.
        XCTAssertTrue(syncSweepMayFollow(error), testCase.name)
      }
      // Whatever the answer: the probe carried no credential of the pairing.
      let hellos = host.hellos
      XCTAssertEqual(hellos.count, 1, diagnostic)
      let auth = try XCTUnwrap(hellos.first?["auth"] as? [String: Any], diagnostic)
      XCTAssertEqual(auth["kind"] as? String, "bootstrap", testCase.name)
      XCTAssertNil(auth["secret"], testCase.name)
      XCTAssertNil(auth["dpop"], testCase.name)
      XCTAssertNil(auth["relayAccountToken"], testCase.name)
      XCTAssertFalse(host.upgradeHeaderNames.contains("x-ade-hello"), testCase.name)
    }
  }

  /// When another client removes a computer from the account, iPhone drops its
  /// saved pairing profile for that computer (matched by host device ID or relay
  /// URL machine key) while leaving active or re-added computers untouched.
  @MainActor
  func testForgetRemovedAccountMachinePairingsDropsRemovedAndKeepsActive() throws {
    let profileKey = "ade.sync.hostProfile"
    let profilesKey = "ade.sync.hostProfiles"
    let previousProfileData = UserDefaults.standard.data(forKey: profileKey)
    let previousProfilesData = UserDefaults.standard.data(forKey: profilesKey)
    UserDefaults.standard.removeObject(forKey: profileKey)
    let (service, database, baseURL) = try makeService()
    defer {
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
      if let previousProfileData {
        UserDefaults.standard.set(previousProfileData, forKey: profileKey)
      } else {
        UserDefaults.standard.removeObject(forKey: profileKey)
      }
      if let previousProfilesData {
        UserDefaults.standard.set(previousProfilesData, forKey: profilesKey)
      } else {
        UserDefaults.standard.removeObject(forKey: profilesKey)
      }
    }

    let removedProfile = HostConnectionProfile(
      hostIdentity: "dev-removed-pc",
      hostName: "Removed PC",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-under-test",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "dev-removed-pc",
      lastSuccessfulAddress: "wss://relay.example/connect/mk-removed-pc",
      savedAddressCandidates: ["wss://relay.example/connect/mk-removed-pc"],
      discoveredLanAddresses: [],
      tailscaleAddress: nil
    )
    let activeProfile = HostConnectionProfile(
      hostIdentity: "dev-readded-pc",
      hostName: "Re-Added PC",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: "phone-under-test",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "dev-readded-pc",
      lastSuccessfulAddress: "wss://relay.example/connect/mk-readded-pc",
      savedAddressCandidates: ["wss://relay.example/connect/mk-readded-pc"],
      discoveredLanAddresses: [],
      tailscaleAddress: nil
    )
    let encodedProfiles = try JSONEncoder().encode([
      "dev-removed-pc": removedProfile,
      "dev-readded-pc": activeProfile,
    ])
    UserDefaults.standard.set(encodedProfiles, forKey: profilesKey)

    let activeMachineJSON = """
      {
        "machineKey": "mk-readded-pc",
        "deviceId": "dev-readded-pc",
        "name": "Re-Added PC",
        "platform": "macOS",
        "deviceType": "desktop",
        "online": true,
        "lastSeenAt": 1700000000000,
        "reachableEndpoints": []
      }
      """.data(using: .utf8)!
    let activeMachine = try JSONDecoder().decode(AccountMachine.self, from: activeMachineJSON)

    service.forgetRemovedAccountMachinePairings(
      removed: [
        AccountRemovedMachine(machineKey: "mk-removed-pc", deviceId: "dev-removed-pc", revokedAt: 1_700_000_000_000),
        AccountRemovedMachine(machineKey: "mk-readded-pc", deviceId: "dev-readded-pc", revokedAt: 1_700_000_000_000),
      ],
      forgotten: [],
      activeMachines: [activeMachine]
    )

    let remainingData = try XCTUnwrap(UserDefaults.standard.data(forKey: profilesKey))
    let remaining = try JSONDecoder().decode([String: HostConnectionProfile].self, from: remainingData)
    XCTAssertEqual(remaining.values.map(\.hostIdentity), ["dev-readded-pc"])
  }

  // MARK: - Fixtures

  private static func decodeMachine(_ json: String) throws -> AccountMachine {
    try JSONDecoder().decode(AccountMachine.self, from: Data(json.utf8))
  }

  private static func attentionItem(
    sessionId: String,
    accountMachineKey: String?
  ) -> AccountAttentionItem {
    AccountAttentionItem(
      id: "item-\(sessionId)",
      revision: 1,
      fingerprint: "fingerprint-\(sessionId)",
      kind: .agent,
      eventKind: .agentRunning,
      phase: .running,
      machine: AccountAttentionMachine(
        machineKey: "publisher-\(accountMachineKey ?? "unknown")",
        accountMachineKey: accountMachineKey,
        name: "Machine",
        online: true,
        lastSeenAt: nil
      ),
      project: AccountAttentionProject(projectId: "project-1", name: "Project"),
      title: "Chat",
      preview: "preview",
      privacyPreview: "private",
      destination: .session(sessionId: sessionId, itemId: nil, eventId: nil),
      occurredAt: Date(),
      updatedAt: Date()
    )
  }

  private static func workspaceSnapshot(
    machineId: String?,
    sessionIds: [String]
  ) -> WorkspaceSnapshot {
    WorkspaceSnapshot(
      generatedAt: Date(),
      agents: sessionIds.map { sessionId in
        AgentSnapshot(
          sessionId: sessionId,
          provider: "claude",
          title: "Chat",
          status: "running",
          awaitingInput: false,
          lastActivityAt: Date(),
          elapsedSeconds: 1,
          preview: nil,
          progress: nil,
          phase: nil,
          toolCalls: 0
        )
      },
      prs: [],
      connection: "connected",
      machineId: machineId
    )
  }
}

/// A local WebSocket host for the candidate tests. It records each upgrade
/// request's header names and each hello, and answers every hello with
/// `answer` (type and payload) under the hello's request id.
final class CandidateTestHost: @unchecked Sendable {
  typealias Answer = @Sendable (_ hello: [String: Any]) -> (type: String, payload: [String: Any])

  private final class Record: @unchecked Sendable {
    let lock = NSLock()
    var hellos: [[String: Any]] = []
    var headerNames: Set<String> = []
    var upgradeRequests = 0
    var connections = 0
  }

  private let listener: NWListener
  private let queue = DispatchQueue(label: "candidate-test-host")
  private let record = Record()
  private let answer: Answer

  init(answer: @escaping Answer) throws {
    self.answer = answer
    let record = self.record
    let webSocket = NWProtocolWebSocket.Options()
    webSocket.autoReplyPing = true
    webSocket.setClientRequestHandler(queue) { _, headers in
      record.lock.withLock {
        record.upgradeRequests += 1
        for header in headers { record.headerNames.insert(header.name.lowercased()) }
      }
      return NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
    }
    let parameters = NWParameters.tcp
    parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
    parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: parameters)
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
  }

  var port: Int { Int(listener.port?.rawValue ?? 0) }
  var progress: String {
    record.lock.withLock {
      "upgrades=\(record.upgradeRequests), accepted=\(record.connections), hellos=\(record.hellos.count)"
    }
  }
  var hellos: [[String: Any]] { record.lock.withLock { record.hellos } }
  var upgradeHeaderNames: Set<String> { record.lock.withLock { record.headerNames } }

  func start() async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      var resumed = false
      listener.stateUpdateHandler = { state in
        guard !resumed else { return }
        switch state {
        case .ready:
          resumed = true
          continuation.resume()
        case .failed(let error):
          resumed = true
          continuation.resume(throwing: error)
        default:
          break
        }
      }
      listener.start(queue: queue)
    }
  }

  func stop() { listener.cancel() }

  private func accept(_ connection: NWConnection) {
    record.lock.withLock { record.connections += 1 }
    connection.start(queue: queue)
    receive(on: connection)
  }

  private func receive(on connection: NWConnection) {
    connection.receiveMessage { [weak self] data, _, _, error in
      guard let self else { return }
      if let data,
         let envelope = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         envelope["type"] as? String == "hello",
         let hello = envelope["payload"] as? [String: Any] {
        self.record.lock.withLock { self.record.hellos.append(hello) }
        let reply = self.answer(hello)
        let out: [String: Any] = [
          "version": 1,
          "type": reply.type,
          "requestId": envelope["requestId"] ?? "",
          "compression": "none",
          "payloadEncoding": "json",
          "payload": reply.payload,
        ]
        if let text = try? JSONSerialization.data(withJSONObject: out) {
          let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
          let context = NWConnection.ContentContext(identifier: "reply", metadata: [metadata])
          connection.send(content: text, contentContext: context, isComplete: true, completion: .idempotent)
        }
      }
      if error == nil { self.receive(on: connection) }
    }
  }
}

/// "This machine is updating" must read the same on the phone as on the
/// desktop (`apps/desktop/src/shared/machineUpdating.ts`), and it must fail
/// closed: a wrong "Updating…" hides a machine that is really gone.
final class SyncMachineUpdatingTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  private func directory(
    startedAgo: TimeInterval,
    platform: String? = "darwin",
    target: String? = "1.2.3",
    lastSeenAfterInstall: TimeInterval? = nil
  ) -> SyncMachineDirectoryUpdating {
    let startedAt = now.addingTimeInterval(-startedAgo)
    return SyncMachineDirectoryUpdating(
      updateState: .installing,
      updateTargetVersion: target,
      updateStateAt: startedAt,
      platform: platform,
      lastSeenAt: lastSeenAfterInstall.map { startedAt.addingTimeInterval($0) }
    )
  }

  func testDecodesOnlyInstallingAndKeepsOlderPayloads() throws {
    func decode(_ extra: String) throws -> AccountMachine {
      try JSONDecoder().decode(
        AccountMachine.self,
        from: Data(#"{"machineKey":"m","reachableEndpoints":[]\#(extra)}"#.utf8)
      )
    }
    let installing = try decode(#","updateState":"installing","updateTargetVersion":" 1.2.3 ","updateStateAt":1800000000000"#)
    XCTAssertEqual(installing.updateState, .installing)
    XCTAssertEqual(installing.updateTargetVersion, "1.2.3")
    XCTAssertEqual(installing.updateStateAt, 1_800_000_000_000)
    for raw in [#","updateState":"downloading""#, #","updateState":"rebooting""#, #","updateState":7"#] {
      XCTAssertNil(try decode(raw).updateState, raw)
    }
    let older = try decode("")
    XCTAssertNil(older.updateState)
    XCTAssertNil(older.updateTargetVersion)
    XCTAssertNil(older.updateStateAt)
  }

  func testFailsClosed() {
    var base = SyncMachineUpdatingInput(now: now, directory: directory(startedAgo: 10))
    XCTAssertNotNil(resolveSyncMachineUpdatingState(base))

    var input = base
    input.directory?.updateState = nil
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "only installing counts")

    input = base
    input.directory?.updateStateAt = nil
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "missing timestamp")

    input = base
    input.directory = directory(startedAgo: -31)
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "future beyond the clock slack")
    input.directory = directory(startedAgo: -29)
    XCTAssertNotNil(resolveSyncMachineUpdatingState(input), "within the clock slack")

    input = base
    input.directory = directory(startedAgo: 20, lastSeenAfterInstall: 6)
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "a heartbeat after the install beat")
    input.directory = directory(startedAgo: 20, lastSeenAfterInstall: 5)
    XCTAssertNotNil(resolveSyncMachineUpdatingState(input))

    input = base
    input.sleepState = .asleep
    input.sleepStateAt = now.addingTimeInterval(-5)
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "slept after the install started")
    input.sleepStateAt = now.addingTimeInterval(-60)
    XCTAssertNotNil(resolveSyncMachineUpdatingState(input), "sleep from before the install")

    for failure in ["auth", "revoked", "unauthorized"] {
      input = base
      input.errorFailure = failure
      XCTAssertNil(resolveSyncMachineUpdatingState(input), failure)
    }
    for failure in ["unreachable", "timeout", "unknown"] {
      input = base
      input.errorFailure = failure
      XCTAssertNotNil(resolveSyncMachineUpdatingState(input), failure)
    }

    input = base
    input.manuallyDisconnected = true
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "manual disconnect")
    input = base
    input.thisComputerOffline = true
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "this phone is offline")

    base.directory = nil
    base.callerInstall = SyncMachineCallerInstall(pendingVersion: "1.2.3", startedAt: now.addingTimeInterval(-10), downloading: true)
    XCTAssertNil(resolveSyncMachineUpdatingState(base), "a download never stops the machine")
    base.callerInstall?.downloading = false
    XCTAssertEqual(resolveSyncMachineUpdatingState(base)?.source, .callerInstall)
  }

  func testConnectedOnTargetOrRestartedOldBrainClears() {
    var input = SyncMachineUpdatingInput(now: now, connected: true, directory: directory(startedAgo: 20))
    input.currentVersion = "1.2.3"
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "back on the target")
    input.currentVersion = "1.2.4"
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "newer than the target")
    input.currentVersion = "1.2.2"
    XCTAssertNotNil(resolveSyncMachineUpdatingState(input), "old brain from before the install")
    input.hostStartedAt = now.addingTimeInterval(-5)
    XCTAssertNil(resolveSyncMachineUpdatingState(input), "old brain restarted after the install")
  }

  func testHostHealthAnnouncementIsPinnedAndBounded() throws {
    let live = try XCTUnwrap(parseSyncHostLiveUpdating(
      ["updating": ["targetVersion": "1.2.3", "startedAgoMs": 4_000, "platform": "win32"]],
      now: now
    ))
    XCTAssertEqual(live.startedAt, now.addingTimeInterval(-4))
    XCTAssertEqual(live.platform, "win32")
    XCTAssertNil(parseSyncHostLiveUpdating(["updating": ["startedAgoMs": 180_000]], now: now))
    XCTAssertNil(parseSyncHostLiveUpdating(["updating": ["startedAgoMs": -1]], now: now))
    XCTAssertNil(parseSyncHostLiveUpdating(["updating": NSNull()], now: now))
    XCTAssertNil(parseSyncHostLiveUpdating(["storageWait": [:]], now: now))
    // Windows' longer window applies to the host's own announcement.
    let verdict = resolveSyncMachineUpdatingState(SyncMachineUpdatingInput(
      now: now.addingTimeInterval(150),
      hostLive: live
    ))
    XCTAssertEqual(verdict?.source, .hostLive)
  }
}
