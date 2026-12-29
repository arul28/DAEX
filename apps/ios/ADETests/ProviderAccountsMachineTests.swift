import XCTest
@testable import ADE

/// Each machine on the AI accounts page talks only to its own host.
///
/// Logins live on the machine, and account ids repeat across machines (every
/// machine's default is `claude`), so a store or quota reading that leaked from
/// one machine to another would show, or change, the wrong person's account.
@MainActor
final class ProviderAccountsMachineTests: XCTestCase {
  /// A machine at the transport boundary: answers each command from a table
  /// and records what it was asked.
  private final class FakeHost: ProviderAccountsHost {
    var responses: [String: Any]
    private(set) var actions: [String] = []
    private(set) var calls: [(action: String, args: [String: Any])] = []
    init(responses: [String: Any]) { self.responses = responses }
    var supportsProviderAccounts: Bool { true }
    var canChangeProviderAccounts: Bool { true }
    var providerAccountsConnected: Bool { true }
    func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
      actions.append(action)
      calls.append((action, args))
      guard let response = responses[action] else {
        throw NSError(domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "no \(action)"])
      }
      return response
    }
  }

  private func account(_ id: String, email: String, isDefault: Bool) -> [String: Any] {
    [
      "id": id, "provider": "claude", "label": id, "configHome": "/home/\(id)",
      "isDefault": isDefault, "createdAt": "2026-01-01T00:00:00Z",
      "account": ["email": email], "signedIn": true,
    ]
  }

  func testEachMachineReadsAndChangesOnlyItsOwnAccountsAndQuota() async throws {
    let settings: [String: Any] = ["settings": ["smartBalance": false, "autoStartWindows": false]]
    let studio = FakeHost(responses: [
      "providerAccounts.list": ["instances": [account("claude", email: "studio@example.com", isDefault: true)]],
      "providerAccounts.getSettings": settings,
      "usage.getQuotaSnapshot": [
        "windows": [[
          "provider": "claude", "windowType": "weekly", "percentUsed": 40,
          "resetsAt": "2026-10-09T00:00:00Z", "resetsInMs": 3_600_000, "accountId": "u-studio",
        ]],
        "accounts": [["id": "u-studio", "provider": "claude", "instanceId": "claude", "machines": []]],
        "lastPolledAt": "2026-10-03T00:00:00Z",
        "errors": [],
      ],
    ])
    let laptop = FakeHost(responses: [
      "providerAccounts.list": ["instances": [
        account("claude", email: "laptop@example.com", isDefault: true),
        account("client", email: "client@example.com", isDefault: false),
      ]],
      "providerAccounts.getSettings": settings,
      "providerAccounts.setDefault": ["instance": account("client", email: "client@example.com", isDefault: true)],
      "usage.getQuotaSnapshot": ["windows": [], "lastPolledAt": "2026-10-03T00:00:00Z", "errors": []],
    ])
    let studioMachine = ProviderAccountsMachine(id: "machine:studio", name: "Studio", host: studio)
    let laptopMachine = ProviderAccountsMachine(id: "machine:mbp", name: "Laptop", host: laptop)

    await studioMachine.claude.load()
    await laptopMachine.claude.load()
    await studioMachine.loadQuota()
    await laptopMachine.loadQuota()

    XCTAssertEqual(studioMachine.claude.accounts.map(\.email), ["studio@example.com"])
    XCTAssertEqual(laptopMachine.claude.accounts.map(\.email), ["laptop@example.com", "client@example.com"])

    // Both defaults are `claude`; only the machine that measured it shows a meter.
    let studioDefault = try XCTUnwrap(studioMachine.claude.account(id: "claude"))
    let laptopDefault = try XCTUnwrap(laptopMachine.claude.account(id: "claude"))
    XCTAssertEqual(providerAccountWindows(studioDefault, snapshot: studioMachine.quota).count, 1)
    XCTAssertTrue(providerAccountWindows(laptopDefault, snapshot: laptopMachine.quota).isEmpty)

    let changed = await laptopMachine.claude.makeDefault(id: "client")
    XCTAssertTrue(changed)
    XCTAssertTrue(laptop.actions.contains("providerAccounts.setDefault"))
    XCTAssertFalse(studio.actions.contains("providerAccounts.setDefault"))
  }

  /// An account setting names its account, and an older ADE that accepts the
  /// call but drops the setting is an error, not a menu that shows it saved.
  /// "Use for new chats" turns smart balance off before it moves the default.
  func testAccountSettingsNameTheAccountAndCatchADroppedSetting() async throws {
    var work = account("work", email: "work@example.com", isDefault: false)
    let host = FakeHost(responses: [
      "providerAccounts.list": ["instances": [account("claude", email: "me@example.com", isDefault: true), work]],
      "providerAccounts.getSettings": ["settings": ["smartBalance": true, "autoStartWindows": false]],
      "providerAccounts.setSettings": ["settings": ["smartBalance": false, "autoStartWindows": false]],
      "providerAccounts.setDefault": ["instance": account("work", email: "work@example.com", isDefault: true)],
    ])
    let store = ProviderAccountsMachine(id: "machine:studio", name: "Studio", host: host).claude
    await store.load()

    // The host read back no cache setting: an older ADE dropped it.
    let dropped = await store.setAccountSetting(id: "work", .mainPromptCache("1h"))
    XCTAssertFalse(dropped)
    XCTAssertNotNil(store.errorMessage)
    let sent = try XCTUnwrap(host.calls.last { $0.action == "providerAccounts.setSettings" }?.args)
    XCTAssertEqual(sent["instanceId"] as? String, "work")
    XCTAssertEqual((sent["settings"] as? [String: Any])?["mainPromptCacheTtl"] as? String, "1h")

    // A host that keeps it reports success; nil restores the default as JSON null.
    work["mainPromptCacheTtl"] = "1h"
    host.responses["providerAccounts.list"] = ["instances": [account("claude", email: "me@example.com", isDefault: true), work]]
    let saved = await store.setAccountSetting(id: "work", .mainPromptCache("1h"))
    XCTAssertTrue(saved)
    _ = await store.setAccountSetting(id: "work", .onExtraUsage(nil))
    let cleared = try XCTUnwrap(host.calls.last { $0.action == "providerAccounts.setSettings" }?.args["settings"] as? [String: Any])
    XCTAssertTrue(cleared["onExtraUsage"] is NSNull)

    let used = await store.useForNewChats(id: "work")
    XCTAssertTrue(used)
    let order = host.actions.filter { $0 == "providerAccounts.setSettings" || $0 == "providerAccounts.setDefault" }
    XCTAssertEqual(Array(order.suffix(2)), ["providerAccounts.setSettings", "providerAccounts.setDefault"])
    XCTAssertEqual(store.settings?.smartBalance, false)
  }

  /// A new Antigravity key never deletes the old one first (the delete reaches
  /// every computer on the account), and counts only when the computer names
  /// the credential Antigravity reads. An older computer replies with no id.
  func testAntigravityKeyIsReplacedInPlaceAndOnlyTheDefaultCredentialCounts() async throws {
    let cases: [(reply: [String: Any], replaced: Bool)] = [
      (["saved": true, "credentialId": "default"], true),
      (["saved": true, "credentialId": "k-2"], false),
      (["saved": true], false),
    ]
    for c in cases {
      let host = FakeHost(responses: ["ai.addProviderApiKey": c.reply])
      let replaced = try await host.replaceAntigravityKey(["provider": "antigravity-gemini", "label": "Key", "key": "fake"])
      XCTAssertEqual(replaced, c.replaced, "\(c.reply)")
      XCTAssertEqual(host.actions, ["ai.addProviderApiKey"])
    }
    let refusing = FakeHost(responses: ["ai.addProviderApiKey": ["saved": false]])
    do {
      _ = try await refusing.replaceAntigravityKey([:])
      XCTFail("A key that wasn't saved must throw.")
    } catch {}
  }

  /// Programmable host for sign-in lifecycle tests (backgrounding into Safari,
  /// transient socket teardown/reconnect, and permanent host refusals).
  private final class SignInTestHost: ProviderAccountsHost {
    var supportsProviderAccounts: Bool { true }
    var canChangeProviderAccounts: Bool { providerAccountsConnected }
    var providerAccountsConnected = true
    var handler: (String, [String: Any]) throws -> Any
    private(set) var calls: [(action: String, args: [String: Any])] = []

    init(handler: @escaping (String, [String: Any]) throws -> Any) {
      self.handler = handler
    }

    func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
      calls.append((action, args))
      return try handler(action, args)
    }
  }

  func testTransientSignInTransportErrorClassification() {
    let notConnected = NSError(domain: "ADE", code: 15, userInfo: [
      NSLocalizedDescriptionKey: "windows is not connected right now.",
      "ADEErrorCode": "not_connected",
    ])
    let unsupported = NSError(domain: "ADE", code: 15, userInfo: [
      NSLocalizedDescriptionKey: "windows cannot do this from the phone yet.",
      "ADEErrorCode": "unsupported_action",
    ])
    let unpaired = NSError(domain: "ADE", code: 14, userInfo: [
      NSLocalizedDescriptionKey: "That machine is not paired with this phone any more.",
      "ADEErrorCode": "unpaired",
    ])
    let retired = NSError(domain: "ADE", code: 26, userInfo: [NSLocalizedDescriptionKey: "Socket retired"])
    let timeout = NSError(domain: "ADE", code: 23, userInfo: [NSLocalizedDescriptionKey: "Timed out"])
    let hostUnavailable = NSError(domain: "ADE", code: 17, userInfo: [
      NSLocalizedDescriptionKey: "Restarting",
      "ADEErrorCode": "host_unavailable",
    ])
    let hostRefusal = NSError(domain: "ADE", code: 17, userInfo: [
      NSLocalizedDescriptionKey: "That sign-in is no longer running.",
      "ADEErrorCode": "command_failed",
    ])
    let urlLost = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost)

    XCTAssertTrue(isTransientSignInTransportError(notConnected))
    XCTAssertTrue(isTransientSignInTransportError(retired))
    XCTAssertTrue(isTransientSignInTransportError(timeout))
    XCTAssertTrue(isTransientSignInTransportError(hostUnavailable))
    XCTAssertTrue(isTransientSignInTransportError(urlLost))
    XCTAssertTrue(isTransientSignInTransportError(QueuedRemoteCommandError(action: "ai.antigravitySignInStatus")))
    XCTAssertTrue(isTransientSignInTransportError(CancellationError()))

    // Pre-dispatch errors never executed on the host; post-dispatch timeouts/teardowns may have.
    XCTAssertTrue(isPreDispatchSignInTransportError(notConnected))
    XCTAssertTrue(isPreDispatchSignInTransportError(hostUnavailable))
    XCTAssertTrue(isPreDispatchSignInTransportError(QueuedRemoteCommandError(action: "ai.antigravitySignInComplete")))
    XCTAssertFalse(isPreDispatchSignInTransportError(retired))
    XCTAssertFalse(isPreDispatchSignInTransportError(timeout))
    XCTAssertFalse(isPreDispatchSignInTransportError(urlLost))

    XCTAssertFalse(isTransientSignInTransportError(unsupported))
    XCTAssertFalse(isTransientSignInTransportError(unpaired))
    XCTAssertFalse(isTransientSignInTransportError(hostRefusal))
  }

  func testWorkProviderSignInSurvivesSafariSwitchDisconnectAndSubmitReconnect() async {
    let waitingState: [String: Any] = [
      "flowId": "flow-1",
      "phase": "waiting",
      "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=1",
      "acceptsCallbackUrl": true,
    ]
    // The computer has the code and Google still checks it.
    let deliveredState: [String: Any] = [
      "flowId": "flow-1",
      "phase": "waiting",
      "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=1",
      "acceptsCallbackUrl": false,
    ]
    let succeededState: [String: Any] = [
      "flowId": "flow-1",
      "phase": "succeeded",
      "acceptsCallbackUrl": false,
    ]
    var codeDelivered = false
    var checkFinished = false

    var statusAttempts = 0
    var completeAttempts = 0
    var onRecoveredPoll: (() -> Void)?
    let host = SignInTestHost { action, _ in
      switch action {
      case "ai.antigravitySignInStart":
        return waitingState
      case "ai.antigravitySignInStatus":
        statusAttempts += 1
        if statusAttempts == 1 {
          throw NSError(domain: "ADE", code: 15, userInfo: [
            NSLocalizedDescriptionKey: "windows is not connected right now.",
            "ADEErrorCode": "not_connected",
          ])
        }
        if statusAttempts == 2 {
          throw NSError(domain: "ADE", code: 26, userInfo: [NSLocalizedDescriptionKey: "Socket retired"])
        }
        onRecoveredPoll?()
        onRecoveredPoll = nil
        if checkFinished { return succeededState }
        return codeDelivered ? deliveredState : waitingState
      case "ai.antigravitySignInComplete":
        completeAttempts += 1
        if completeAttempts == 1 {
          throw NSError(domain: "ADE", code: 14, userInfo: [
            NSLocalizedDescriptionKey: "Can't reach windows right now.",
            "ADEErrorCode": "not_connected",
          ])
        }
        codeDelivered = true
        return deliveredState
      default:
        return [:]
      }
    }

    var openedURLs: [URL] = []
    let controller = WorkProviderSignInController(
      provider: "antigravity",
      host: host,
      instanceId: nil,
      pollIntervalNanoseconds: 0,
      reconnectPollIntervalNanoseconds: 0,
      startRetryWaitsNanoseconds: [0, 0],
      submitRetryWaitsNanoseconds: [0, 0, 0],
      openURLHandler: { openedURLs.append($0) }
    )

    // Start while background-safe: pause immediately after start to verify
    // scene backgrounding stops polling cleanly.
    controller.setSceneActive(false)
    await controller.start()
    XCTAssertEqual(controller.phase, .waiting)
    XCTAssertTrue(controller.awaitingCode)
    XCTAssertEqual(openedURLs.count, 1)
    let start = host.calls.first { $0.action == "ai.antigravitySignInStart" }
    XCTAssertEqual(start?.args["method"] as? String, "oauth-personal")
    XCTAssertEqual(start?.args["transport"] as? String, "paste")

    host.providerAccountsConnected = false
    let callsWhileBackgrounded = host.calls.count
    await Task.yield()
    XCTAssertEqual(host.calls.count, callsWhileBackgrounded)

    // Return to foreground: poll resumes, survives ADE 15 + ADE 26, and stays waiting.
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      onRecoveredPoll = { continuation.resume() }
      host.providerAccountsConnected = true
      controller.setSceneActive(true)
    }
    await Task.yield()
    XCTAssertGreaterThanOrEqual(statusAttempts, 3)
    XCTAssertEqual(controller.phase, .waiting)
    XCTAssertTrue(controller.awaitingCode)
    XCTAssertFalse(controller.reconnecting)

    // Submitting a pasted code during a reconnect blip retries and completes.
    await controller.submit(code: "4/0A-google-auth-code")
    XCTAssertEqual(completeAttempts, 2)
    // Delivered, not signed in yet: the field goes, and the check goes on.
    XCTAssertEqual(controller.phase, .verifying)
    XCTAssertFalse(controller.awaitingCode)
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      onRecoveredPoll = { continuation.resume() }
      checkFinished = true
    }
    for _ in 0..<20 where controller.phase != .done { await Task.yield() }
    XCTAssertEqual(controller.phase, .done)
    XCTAssertFalse(controller.reconnecting)

    // A genuine host application refusal ends the flow instead of spinning forever.
    var onRefusalSent: (() -> Void)?
    let failingHost = SignInTestHost { action, _ in
      if action == "ai.antigravitySignInStart" { return waitingState }
      onRefusalSent?()
      onRefusalSent = nil
      throw NSError(domain: "ADE", code: 17, userInfo: [
        NSLocalizedDescriptionKey: "That sign-in is no longer running.",
        "ADEErrorCode": "command_failed",
      ])
    }
    let failingController = WorkProviderSignInController(
      provider: "antigravity",
      host: failingHost,
      instanceId: nil,
      pollIntervalNanoseconds: 0,
      reconnectPollIntervalNanoseconds: 0,
      startRetryWaitsNanoseconds: [0],
      submitRetryWaitsNanoseconds: [0],
      openURLHandler: { _ in }
    )
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      onRefusalSent = { continuation.resume() }
      Task { @MainActor in await failingController.start() }
    }
    for _ in 0..<20 where failingController.phase != .failed {
      await Task.yield()
    }
    XCTAssertEqual(failingController.phase, .failed)
    XCTAssertEqual(failingController.message, "That sign-in is no longer running.")
  }

  func testSettingsMachinesEqualConnectionsNoAutoPromotion() throws {
    let migratedKey = "ade.fleet.connectedSetMigrated.v2"
    let previousMigrated = UserDefaults.standard.object(forKey: migratedKey)
    UserDefaults.standard.set(true, forKey: migratedKey)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: folder)
    let service = SyncService(database: database)
    service.clearSavedProfilesForTesting()
    let fleet = MachineFleet()
    fleet.attach(service)
    fleet.forgetConnectionChoices(keeping: [])
    defer {
      fleet.forgetConnectionChoices(keeping: [])
      service.clearSavedProfilesForTesting()
      database.close()
      try? FileManager.default.removeItem(at: folder)
      if let previousMigrated {
        UserDefaults.standard.set(previousMigrated, forKey: migratedKey)
      } else {
        UserDefaults.standard.removeObject(forKey: migratedKey)
      }
    }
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
    let laptop = HostConnectionProfile(
      hostIdentity: "laptop-id",
      hostName: "Alpha Laptop",
      port: 8788,
      authKind: "paired",
      pairedDeviceId: "phone",
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "laptop-id",
      lastSuccessfulAddress: "192.168.1.114",
      savedAddressCandidates: ["192.168.1.114"],
      discoveredLanAddresses: ["192.168.1.114"],
      tailscaleAddress: nil
    )
    service.installSavedProfileForTesting(studio, token: "studio-secret", makeActive: true)
    service.installSavedProfileForTesting(laptop, token: "laptop-secret", makeActive: false)
    fleet.reconcile()

    let controller = SettingsMachineController()
    controller.bind(syncService: service, fleet: fleet)

    // Connecting another saved computer while the project socket is detached uses
    // fleet without switching or promoting focus.
    service.disconnectForUserConnectionChange()
    let rowsAfterDisconnect = settingsMachines(
      syncService: service,
      account: AccountService.shared,
      fleet: fleet,
      hidden: HiddenMachineStore.shared
    )
    let laptopRow = try XCTUnwrap(rowsAfterDisconnect.first { $0.machineKey == "machine:laptop-id" })
    XCTAssertEqual(laptopRow.link, .available)
    controller.connect(laptopRow)
    XCTAssertTrue(fleet.isPinned("machine:laptop-id"), "Saved computer connects via fleet.")
    XCTAssertEqual(service.workspaceMachineKey, "machine:studio-id", "Connecting a peer preserves the open checkout.")
    XCTAssertFalse(service.connectionState == .connected || service.connectionState == .connecting)

    // Equal connected ordering: live first, then by visible name.
    let studioConnected = SettingsMachine(
      id: "studio", name: "Mac Studio", symbol: "desktopcomputer", machineKey: "machine:studio-id",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "studio-id", detail: nil, projects: []
    )
    let alphaConnected = SettingsMachine(
      id: "laptop", name: "Alpha Laptop", symbol: "laptopcomputer", machineKey: "machine:laptop-id",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "laptop-id", detail: nil, projects: []
    )
    let sections = settingsMachineSections([studioConnected, alphaConnected])
    XCTAssertEqual(sections.connected.map(\.id), ["laptop", "studio"])

    // Explicit disconnect of the current project socket never auto-promotes another machine.
    controller.disconnect(studioConnected)
    XCTAssertEqual(service.workspaceMachineKey, "machine:studio-id")
    XCTAssertTrue(service.workspaceDisconnectedByUser)
    XCTAssertTrue(fleet.isPinned("machine:laptop-id"), "Other connected computers stay connected.")

    // Explicit disconnect of a fleet machine marks it disconnected by user.
    controller.disconnect(alphaConnected)
    XCTAssertTrue(fleet.isDisconnectedByUser("machine:laptop-id"))
    XCTAssertFalse(fleet.isPinned("machine:laptop-id"))
  }

  func testBotUnattendedSubscriptionNoticeDoesNotDefaultUnknownModelsToClaude() {
    XCTAssertNil(botUnattendedSubscriptionNotice(modelId: "kimi-k2.5"))
    XCTAssertNil(botUnattendedSubscriptionNotice(modelId: "kimi-k2.5", provider: "factory"))
    XCTAssertNil(botUnattendedSubscriptionNotice(modelId: "gpt-5.3-codex", provider: "droid"))
    XCTAssertNil(botUnattendedSubscriptionNotice(modelId: "opencode/anthropic/claude-opus-5-5"))
    XCTAssertNil(botUnattendedSubscriptionNotice(modelId: "unlisted-model-id"))
    XCTAssertTrue(botUnattendedSubscriptionNotice(modelId: "anthropic/claude-sonnet-4-6")?.contains("Claude subscription") == true)
    XCTAssertTrue(botUnattendedSubscriptionNotice(modelId: "openai/gpt-5.3-codex")?.contains("ChatGPT or Codex subscription") == true)
  }
}
