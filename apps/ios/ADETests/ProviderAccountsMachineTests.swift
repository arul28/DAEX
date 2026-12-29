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

  // MARK: - A scout's API key (billing)

  func testScoutKeyChoiceReadsOnlyNativeModelsAndStaysWithinOneProvider() throws {
    for id in ["kimi-k2.5", "unlisted-model-id", "opencode/anthropic/claude-opus-5-5", "github-copilot/claude-sonnet-4.6", "claude:work:claude-opus-5-6"] {
      XCTAssertNil(BotRegistry.nativeProvider(modelId: id), id)
    }
    XCTAssertEqual(BotRegistry.nativeProvider(modelId: "anthropic/claude-sonnet-4-6"), .claude)
    XCTAssertEqual(BotRegistry.nativeProvider(modelId: "openai/gpt-5.3-codex"), .codex)
    XCTAssertEqual(BotRegistry.nativeProvider(modelId: "claude:default:claude-opus-5-6"), .claude)

    XCTAssertNil(BotBrain(modelId: "anthropic/claude-opus-5-6", reasoningEffort: nil).json["useApiKey"])
    XCTAssertNil(BotBrain(modelId: "anthropic/claude-opus-5-6", reasoningEffort: nil, useApiKey: false).json["useApiKey"])
    let onKey = BotBrain(modelId: "anthropic/claude-opus-5-6", reasoningEffort: "high", useApiKey: true)
    XCTAssertEqual(onKey.json["useApiKey"] as? Bool, true)
    XCTAssertTrue(BotRegistry.keepsApiKey(onKey, next: "anthropic/claude-opus-5-6"), "a thinking-level change keeps it")
    XCTAssertFalse(BotRegistry.keepsApiKey(onKey, next: "openai/gpt-5.3-codex"), "another provider's key is never picked for the person")

    let botId = "bot_" + String(repeating: "a", count: 26)
    let written = try BotRegistry.validate(BotRegistryWrite(part: .brain, botId: botId, value: ["modelId": "opencode/kimi-k2.5", "useApiKey": true] as [String: Any]))
    XCTAssertNil((written.value as? [String: Any])?["useApiKey"])
  }

  func testCloudScoutNeedsAChosenWorkingKeyBeforeAnyRowIsPlanned() throws {
    let botId = "bot_" + String(repeating: "a", count: 26)
    let stamp = "2026-12-29T00:00:00.000Z"
    let cloud = BotHome.cloud(instanceId: nil, deviceId: nil, machineKey: nil, name: nil, chosenAt: stamp)
    let mac = BotHome.machine(deviceId: "mac", name: "Studio", hostname: nil, chosenAt: stamp)
    let record: [String: Any] = [
      "v": 1, "id": botId, "kind": "bot", "name": "Scanner", "look": ["animal": "lion", "color": "indigo"],
      "createdAt": stamp, "createdBy": ["kind": "person"],
    ]
    let claude = BotBrain(modelId: "anthropic/claude-opus-5-6", reasoningEffort: nil)
    let claudeOnKey = BotBrain(modelId: "anthropic/claude-opus-5-6", reasoningEffort: nil, useApiKey: true)
    let other = BotBrain(modelId: "opencode/kimi-k2.5", reasoningEffort: nil)

    func write(_ part: BotRegistryPart, _ value: Any) -> BotRegistryWrite { BotRegistryWrite(part: part, botId: botId, value: value) }
    func rows(_ home: BotHome, _ brain: BotBrain) -> [BotRegistryRowInput] {
      let parts: [(BotRegistryPart, Any)] = [(.bot, record), (.home, home.json), (.brain, brain.json)]
      return parts.map { BotRegistryRowInput(scope: BotRegistry.scope, key: BotRegistry.settingKey($0.0, botId), value: $0.1, updatedAt: stamp) }
    }
    func plan(_ writes: [BotRegistryWrite], _ rows: [BotRegistryRowInput], key: CloudSignInKeyState = .automatic) throws -> Int {
      try BotRegistry.planBatch(writes, rows: rows, keyState: { _ in key }).count
    }
    func create(_ home: BotHome, _ brain: BotBrain) -> [BotRegistryWrite] {
      [write(.home, home.json), write(.brain, brain.json), write(.bot, record)]
    }

    // Making one: a saved key alone is never the choice, and a choice alone is not a working key.
    XCTAssertThrowsError(try plan(create(cloud, claude), []))
    XCTAssertEqual(try plan(create(cloud, claudeOnKey), [], key: .explicit), 3)
    for key in [CloudSignInKeyState.rejected, .absent, .unknown] {
      XCTAssertThrowsError(try plan(create(cloud, claudeOnKey), [], key: key))
    }
    XCTAssertEqual(try plan(create(cloud, other), [], key: .absent), 3)
    XCTAssertEqual(try plan(create(mac, claude), [], key: .absent), 3, "a person's computer runs the subscription")

    // Moving one, with or without the key chosen in the same batch.
    XCTAssertThrowsError(try plan([write(.home, cloud.json)], rows(mac, claude)))
    XCTAssertEqual(try plan([write(.home, cloud.json), write(.brain, claudeOnKey.json)], rows(mac, claude)), 2)
    XCTAssertEqual(try plan([write(.home, mac.json)], rows(cloud, claude), key: .absent), 1)

    // A Cloud choice from an open settings page cannot select the personal
    // computer's default key, or restore a key another device turned off.
    let expected = try XCTUnwrap(BotRegistry.parse(rows(cloud, claudeOnKey)).bots.first)
    let chooseKey = [write(.brain, claudeOnKey.json)]
    XCTAssertThrowsError(try BotRegistry.planBatch(chooseKey, rows: rows(mac, claudeOnKey), expecting: expected) { _ in .explicit })
    XCTAssertThrowsError(try BotRegistry.planBatch(chooseKey, rows: rows(cloud, claude), expecting: expected) { _ in .explicit })
    XCTAssertEqual(try BotRegistry.planBatch(chooseKey, rows: rows(cloud, claudeOnKey), expecting: expected) { _ in .explicit }.count, 1)

    // Changing its model there; a legacy one can still be renamed and get a new computer.
    XCTAssertThrowsError(try plan([write(.brain, claude.json)], rows(cloud, other)))
    XCTAssertEqual(try plan([write(.brain, claude.json)], rows(mac, other), key: .absent), 1)
    XCTAssertEqual(try plan([write(.bot, record), write(.home, cloud.json)], rows(cloud, claude), key: .absent), 2)
  }

  // MARK: - Provider settings parity contracts (Stream P3)

  func testAntigravityComputerStateDecodesEffectiveMethodEmailAndLegacyEnterprise() throws {
    // Google OAuth with missing recordedMethod normalizes to oauth-personal.
    let missingRecorded = try XCTUnwrap(AntigravityComputerState([
      "signedIn": true,
      "recordedMethod": NSNull(),
      "effectiveMethod": "oauth-personal",
      "accountEmail": "ada@example.com",
      "accountEmailPending": false,
    ]))
    XCTAssertEqual(missingRecorded.method, "oauth-personal")
    XCTAssertEqual(missingRecorded.methodLabel, "Google account")
    XCTAssertEqual(missingRecorded.accountEmail, "ada@example.com")
    XCTAssertFalse(missingRecorded.usesKey)
    XCTAssertTrue(missingRecorded.canSignOutGoogle)

    // Legacy host without effectiveMethod still normalizes signed-in Google login.
    let legacySignedIn = try XCTUnwrap(AntigravityComputerState([
      "signedIn": true,
      "accountEmailPending": true,
    ]))
    XCTAssertEqual(legacySignedIn.effectiveMethod, "oauth-personal")
    XCTAssertEqual(legacySignedIn.methodLabel, "Google account")
    XCTAssertTrue(legacySignedIn.accountEmailPending)

    // Legacy Gemini Enterprise gets distinct label (not mislabeled as personal Google).
    let enterprise = try XCTUnwrap(AntigravityComputerState([
      "signedIn": true,
      "recordedMethod": "oauth-business",
      "effectiveMethod": "oauth-business",
      "accountEmail": "corp@company.com",
    ]))
    XCTAssertTrue(enterprise.isLegacyEnterprise)
    XCTAssertEqual(enterprise.methodLabel, "Gemini Enterprise (legacy)")
    XCTAssertTrue(enterprise.canSignOutGoogle)

    // Key methods are not Google-sign-outable and carry distinct labels.
    let geminiKey = try XCTUnwrap(AntigravityComputerState([
      "signedIn": true,
      "recordedMethod": "gemini-api-key",
      "effectiveMethod": "gemini-api-key",
    ]))
    XCTAssertTrue(geminiKey.usesKey)
    XCTAssertFalse(geminiKey.canSignOutGoogle)
    XCTAssertEqual(geminiKey.methodLabel, "Gemini API key")

    let agentPlatform = try XCTUnwrap(AntigravityComputerState([
      "signedIn": true,
      "recordedMethod": "agent-platform",
      "effectiveMethod": "agent-platform",
      "agentPlatform": ["project": "proj-1", "location": "us-central1"],
    ]))
    XCTAssertTrue(agentPlatform.usesKey)
    XCTAssertEqual(agentPlatform.methodLabel, "Agent Platform")
    XCTAssertEqual(agentPlatform.project, "proj-1")
    XCTAssertEqual(agentPlatform.location, "us-central1")
  }

  func testDefaultSelectedProviderComputerPrefersOwnComputersOverCloud() {
    let liveOwn = SettingsProviderComputer(id: "m-live", name: "Studio", symbol: "desktopcomputer", kind: .live)
    let offlineOwn = SettingsProviderComputer(id: "m-off", name: "Laptop", symbol: "laptopcomputer", kind: .offline)
    let cloud = SettingsProviderComputer(id: SettingsProvidersPage.cloudScopeId, name: Brand.cloudName, symbol: "cloud.fill", kind: .cloud)

    // Offline own computer MUST win over Cloud (H8).
    XCTAssertEqual(defaultSelectedProviderComputer(from: [offlineOwn, cloud])?.id, "m-off")
    XCTAssertEqual(defaultSelectedProviderComputer(from: [cloud, offlineOwn])?.id, "m-off")
    // Live own computer wins over offline own and Cloud.
    XCTAssertEqual(defaultSelectedProviderComputer(from: [cloud, offlineOwn, liveOwn])?.id, "m-live")
    // Cloud is chosen when there are no own computers.
    XCTAssertEqual(defaultSelectedProviderComputer(from: [cloud])?.id, SettingsProvidersPage.cloudScopeId)
  }

  func testCloudComputerGroupingAndSleepingDefaultCollapse() throws {
    func instance(_ id: String, status: String, machineKey: String? = "m-1") throws -> CloudServerInstance {
      var payload: [String: Any] = ["id": id, "name": id, "status": status, "pastDue": false]
      if let machineKey {
        payload["metadata"] = ["ade_machine_key": machineKey]
      }
      let data = try JSONSerialization.data(withJSONObject: payload)
      return try JSONDecoder().decode(CloudServerInstance.self, from: data)
    }

    let awake1 = try instance("a1", status: "running", machineKey: "m-a1")
    let sleep1 = try instance("s1", status: "sleeping", machineKey: "m-s1")
    let sleep2 = try instance("s2", status: "sleeping", machineKey: "m-s2")
    let sleep3 = try instance("s3", status: "sleeping", machineKey: "m-s3")
    let sleep4 = try instance("s4", status: "sleeping", machineKey: "m-s4")
    let starting = try instance("st1", status: "starting", machineKey: "m-st1")

    // Awake present -> sleeping collapsed by default.
    let mixed = groupCloudComputers([sleep1, awake1, starting])
    XCTAssertEqual(mixed.awake.map(\.id), ["a1"])
    XCTAssertEqual(mixed.sleeping.map(\.id), ["s1"])
    XCTAssertEqual(mixed.other.map(\.id), ["st1"])
    XCTAssertTrue(mixed.sleepingCollapsedByDefault)

    // <= 3 sleeping and 0 awake -> expanded by default.
    let fewSleeping = groupCloudComputers([sleep1, sleep2, sleep3])
    XCTAssertFalse(fewSleeping.sleepingCollapsedByDefault)

    // > 3 sleeping and 0 awake -> collapsed by default.
    let manySleeping = groupCloudComputers([sleep1, sleep2, sleep3, sleep4])
    XCTAssertTrue(manySleeping.sleepingCollapsedByDefault)
  }

  func testApiKeyOnlyLoginsPreferApiKeyAndAccountKeyStoreContracts() async throws {
    // H5: API-key-only and environment logins never read as "Not signed in".
    let apiKeyAccount = ProviderAccount(
      id: "codex", provider: "codex", label: "Codex", configHome: "/home/codex",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: nil,
      signedIn: false, apiKeyLogin: true
    )
    XCTAssertEqual(apiKeyAccount.displayName, "API key")
    XCTAssertEqual(providerAccountDetailLine(apiKeyAccount), "API key detected")

    let envAccount = ProviderAccount(
      id: "claude", provider: "claude", label: "Claude", configHome: "/home/claude",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: nil,
      signedIn: false, environmentLogin: true
    )
    XCTAssertEqual(envAccount.displayName, "Environment login")
    XCTAssertEqual(providerAccountDetailLine(envAccount), "Signed in via environment")

    // Routing badge suppresses subscription "New chats" when preferApiKey is active,
    // while Smart Balance overrides preferApiKey.
    let sub = ProviderAccount(
      id: "claude", provider: "claude", label: "Claude", configHome: "/home/claude",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: .init(email: "a@example.com"),
      signedIn: true
    )
    XCTAssertEqual(providerAccountRoutingBadge(sub, smartBalance: false, preferApiKey: false, isNext: false), "New chats")
    XCTAssertNil(providerAccountRoutingBadge(sub, smartBalance: false, preferApiKey: true, isNext: false))
    XCTAssertEqual(providerAccountRoutingBadge(sub, smartBalance: true, preferApiKey: true, isNext: true), "Next chat")

    // Store setPreferApiKey(true) -> useForNewChats(id:) calls setDefault and clears preferApiKey.
    let subHost = FakeHost(responses: [
      "providerAccounts.list": ["instances": [account("claude", email: "a@example.com", isDefault: true)]],
      "providerAccounts.getSettings": ["settings": ["smartBalance": false, "autoStartWindows": false]],
      "providerAccounts.setSettings": ["settings": ["smartBalance": false, "autoStartWindows": false, "preferApiKey": true]],
      "providerAccounts.setDefault": ["instance": account("claude", email: "a@example.com", isDefault: true)],
    ])
    let subStore = ProviderAccountsMachine(id: "m1", name: "Mac", host: subHost).claude
    await subStore.load()
    let setPrefer = await subStore.setPreferApiKey(true)
    XCTAssertTrue(setPrefer)
    XCTAssertEqual(subStore.settings?.prefersApiKey, true)
    let switchedBack = await subStore.useForNewChats(id: "claude")
    XCTAssertTrue(switchedBack)
    XCTAssertEqual(subStore.settings?.prefersApiKey, false)
    XCTAssertTrue(subHost.actions.contains("providerAccounts.setDefault"))

    // AccountProviderKeysStore + WhereScope addingMachine with DAEX Cloud ("__ade_cloud__").
    let host = FakeHost(responses: [
      "ai.listAccountProviderApiKeys": [[
        "provider": "openai",
        "credentialId": "default",
        "label": "Codex",
        "maskedTail": "••••1234",
        "where": ["mode": "only", "machines": ["mac-1"]],
        "availableHere": true,
        "availableOnCloud": false,
      ]],
      "ai.setProviderApiKeyWhere": [
        "provider": "openai",
        "credentialId": "default",
        "label": "Codex",
        "maskedTail": "••••1234",
        "where": ["mode": "only", "machines": ["mac-1", IntegrationWhereScope.cloudKey]],
        "availableHere": true,
        "availableOnCloud": true,
      ],
      "ai.removeProviderApiKey": ["removed": true, "credentialId": "default"],
    ])
    let keysStore = AccountProviderKeysStore()
    await keysStore.load(using: host)
    let loaded = try XCTUnwrap(keysStore.summary(for: .openai))
    XCTAssertTrue(loaded.availableHere)
    XCTAssertFalse(loaded.availableOnCloud)

    let withCloud = loaded.whereScope.addingMachine(IntegrationWhereScope.cloudKey)
    XCTAssertEqual(withCloud, IntegrationWhereScope(whereMode: .only, machines: ["mac-1", "__ade_cloud__"]))
    let options = [
      IntegrationMachineOption(key: "mac-1", name: "MacBook", subtitle: "Mac", symbol: "laptopcomputer", isCloud: false, online: true),
      IntegrationMachineOption(key: IntegrationWhereScope.cloudKey, name: Brand.cloudName, subtitle: "Cloud computers", symbol: "cloud.fill", isCloud: true, online: true),
    ]
    XCTAssertEqual(withCloud.providerKeyWhereSummary(machines: options), "MacBook + \(Brand.cloudName)")

    let updated = await keysStore.setWhere(provider: .openai, whereScope: withCloud, using: host)
    XCTAssertEqual(updated?.availableOnCloud, true)
    let removed = await keysStore.remove(provider: .openai, using: host)
    XCTAssertTrue(removed)
    XCTAssertNil(keysStore.summary(for: .openai))
  }

  func testLegacyProviderRefusalAndAntigravityKeyOutcome() async throws {
    let legacyError = NSError(domain: "ADE", code: 17, userInfo: [NSLocalizedDescriptionKey: "Choose Claude Code."])
    XCTAssertTrue(isLegacyProviderRefusalError(legacyError))
    XCTAssertEqual(signInFailureMessage(legacyError, machineName: "Mac Studio"), SettingsPageCopy.updateADE(on: "Mac Studio"))

    let missingIdHost = FakeHost(responses: ["ai.addProviderApiKey": ["saved": true]])
    let outcome = try await missingIdHost.replaceAntigravityKeyOutcome(["provider": "antigravity-gemini", "label": "Key", "key": "fake"])
    XCTAssertEqual(outcome, .legacyMissingId)
  }

  func testAutomaticApiKeyChoiceMissingKeyWarningAndCloudBadgeState() {
    let signedOutSlot = ProviderAccount(
      id: "claude", provider: "claude", label: "Claude", configHome: "/home/claude",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: nil, signedIn: false
    )
    let signedInSlot = ProviderAccount(
      id: "claude", provider: "claude", label: "Claude", configHome: "/home/claude",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: .init(email: "a@example.com"), signedIn: true
    )

    // M1: No signed-in subscription + saved key in scope -> automatically in use.
    let autoChoice = providerApiKeyChoice(
      provider: .claude,
      accounts: [signedOutSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil
    )
    XCTAssertTrue(autoChoice.inUse)
    XCTAssertFalse(autoChoice.missing)

    // Subscription signed in without preferApiKey -> subscription wins.
    let subWins = providerApiKeyChoice(
      provider: .claude,
      accounts: [signedInSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil
    )
    XCTAssertFalse(subWins.inUse)
    XCTAssertFalse(subWins.missing)

    // preferApiKey == true when no key is available on this computer -> missing warning.
    let missingChoice = providerApiKeyChoice(
      provider: .claude,
      accounts: [signedInSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false, preferApiKey: true),
      keyAvailableHere: false,
      keysLoading: false,
      keysError: nil
    )
    XCTAssertFalse(missingChoice.inUse)
    XCTAssertTrue(missingChoice.missing)

    // Smart Balance overrides preferApiKey on Claude.
    let smartBlocks = providerApiKeyChoice(
      provider: .claude,
      accounts: [signedInSlot],
      settings: ProviderAccountSettings(smartBalance: true, autoStartWindows: false, preferApiKey: true),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil
    )
    XCTAssertTrue(smartBlocks.smartBalance)
    XCTAssertFalse(smartBlocks.inUse)
    XCTAssertFalse(smartBlocks.missing)

    // Only an explicit Cloud preference permits automatic API use.
    let cloudManual = providerApiKeyChoice(
      provider: .claude, accounts: [signedOutSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false, preferApiKey: true),
      keyAvailableHere: true, keysLoading: false, keysError: nil, isCloudComputer: true
    )
    XCTAssertFalse(cloudManual.inUse)
    let cloudDefault = providerApiKeyChoice(
      provider: .claude, accounts: [signedInSlot], settings: nil,
      keyAvailableHere: true, keysLoading: false, keysError: nil, useWhenSignedOut: false,
      isCloudComputer: true, useForCloudChats: true
    )
    XCTAssertTrue(cloudDefault.inUse)
    XCTAssertNil(cloudApiKeyCardState(availableOnCloud: true, isAntigravity: false).activeBadge)
    XCTAssertNil(cloudApiKeyCardState(availableOnCloud: false, isAntigravity: false, useForCloudChats: true).activeBadge)
    XCTAssertNotNil(cloudApiKeyCardState(availableOnCloud: true, isAntigravity: true, useForCloudChats: true).activeBadge)
  }

  func testSetPreferApiKeyCatchesLegacyDroppedSetting() async {
    // M8: <= v1.2.157 host accepts setSettings and drops preferApiKey.
    let legacyHost = FakeHost(responses: [
      "providerAccounts.list": ["instances": [account("claude", email: "a@example.com", isDefault: true)]],
      "providerAccounts.getSettings": ["settings": ["smartBalance": false, "autoStartWindows": false]],
      "providerAccounts.setSettings": ["settings": ["smartBalance": false, "autoStartWindows": false]],
    ])
    let store = ProviderAccountsMachine(id: "m1", name: "Mac Studio", host: legacyHost).claude
    await store.load()
    let saved = await store.setPreferApiKey(true, machineName: "Mac Studio")
    XCTAssertFalse(saved)
    XCTAssertEqual(store.settings?.prefersApiKey, false)
    XCTAssertTrue(store.errorMessage?.contains("Update \(Brand.name) on Mac Studio") == true)
  }

  func testRemoveKeyRequiresRemovedConfirmationAndHostSwapResetsUnsupported() async {
    // H3 iOS: remove returns false when host returns { removed: false } and keeps key visible.
    let refusingRemoveHost = FakeHost(responses: [
      "ai.listAccountProviderApiKeys": [[
        "provider": "anthropic",
        "credentialId": "default",
        "label": "Claude Code",
        "maskedTail": "••••9999",
        "where": ["mode": "everywhere", "machines": []],
        "availableHere": true,
        "availableOnCloud": true,
      ]],
      "ai.removeProviderApiKey": ["removed": false, "credentialId": "default"],
    ])
    let store = AccountProviderKeysStore()
    await store.load(using: refusingRemoveHost)
    XCTAssertNotNil(store.summary(for: .anthropic))
    let removed = await store.remove(provider: .anthropic, using: refusingRemoveHost)
    XCTAssertFalse(removed)
    XCTAssertNotNil(store.summary(for: .anthropic), "Key must stay visible when host did not confirm removal.")
    XCTAssertNotNil(store.errorMessage)

    // M6: Switching from an unsupported host to a live supporting host resets unsupported.
    let unsupportedHost = SignInTestHost { _, _ in
      throw NSError(domain: "ADE", code: 15, userInfo: [
        NSLocalizedDescriptionKey: "Unsupported",
        "ADEErrorCode": "unsupported_action",
      ])
    }
    await store.load(using: unsupportedHost)
    XCTAssertTrue(store.unsupported)

    await store.load(using: refusingRemoveHost)
    XCTAssertFalse(store.unsupported)
    XCTAssertEqual(store.summary(for: .anthropic)?.maskedTail, "••••9999")
  }

  func testHasSavedDefaultApiKeyRejectsEnvOnlyKeys() async {
    // L2: source == "env" must NOT count as a saved default store key.
    let envOnlyHost = FakeHost(responses: [
      "ai.listAccountProviderApiKeys": [],
      "ai.listProviderApiKeys": [[
        "provider": "antigravity-gemini",
        "credentialId": "default",
        "source": "env",
      ]],
    ])
    let envResult = await envOnlyHost.hasSavedDefaultApiKey(for: .antigravityGemini)
    XCTAssertEqual(envResult, false)

    let storedDefaultHost = FakeHost(responses: [
      "ai.listAccountProviderApiKeys": [],
      "ai.listProviderApiKeys": [[
        "provider": "antigravity-gemini",
        "credentialId": "default",
        "source": "store",
      ]],
    ])
    let storedResult = await storedDefaultHost.hasSavedDefaultApiKey(for: .antigravityGemini)
    XCTAssertEqual(storedResult, true)
  }

  func testStartingContextStoreDecodesAndSuppressesLegacyRefusals() async {
    // M9: Legacy "Choose Claude Code." refusal hides cleanly as unsupported.
    let legacyHost = SignInTestHost { _, _ in
      throw NSError(domain: "ADE", code: 17, userInfo: [NSLocalizedDescriptionKey: "Choose Claude Code."])
    }
    let contextStore = ProviderContextInventoryStore()
    await contextStore.load(providerId: "codex", computerId: "m-legacy", projectId: "p1", host: legacyHost, force: true)
    XCTAssertEqual(contextStore.state, .unsupported)

    // Valid inventory decodes file count and token totals.
    let liveHost = FakeHost(responses: [
      "ai.getProviderContextInventory": [
        "provider": "codex",
        "coverage": "good",
        "coverageNote": "Includes project instructions.",
        "listedTokens": 1200,
        "items": [[
          "id": "i1",
          "owner": "project",
          "kind": "instructions",
          "label": "AGENTS.md",
          "source": "~/repo/AGENTS.md",
          "path": "/Users/test/repo/AGENTS.md",
          "tokens": 1200,
          "sizeKind": "estimated",
          "timing": "every-request",
        ]],
      ],
    ])
    await contextStore.load(providerId: "codex", computerId: "m-live", projectId: "p1", host: liveHost, force: true)
    if case .loaded(let inventory) = contextStore.state {
      XCTAssertEqual(inventory.fileCount, 1)
      XCTAssertEqual(inventory.totalTokens, 1200)
    } else {
      XCTFail("Expected loaded inventory, got \(contextStore.state)")
    }
  }

  func testSharedProviderKeyUseWhenSignedOutRejectionAndTestConnectionContracts() async throws {
    // Decode useWhenSignedOut, keyVersion, rejectedAt, rejectedReason — and default true when omitted.
    let legacyData = try JSONSerialization.data(withJSONObject: [
      "provider": "anthropic",
      "credentialId": "default",
      "label": "Claude Code",
      "maskedTail": "••••1111",
      "where": ["mode": "everywhere", "machines": []],
      "availableHere": true,
      "availableOnCloud": true,
    ])
    let legacySummary = try JSONDecoder().decode(AccountProviderKeySummary.self, from: legacyData)
    XCTAssertTrue(legacySummary.useWhenSignedOut)
    XCTAssertFalse(legacySummary.isRejected)

    let rejectedData = try JSONSerialization.data(withJSONObject: [
      "provider": "openai",
      "credentialId": "default",
      "label": "Codex",
      "maskedTail": "••••2222",
      "where": ["mode": "everywhere", "machines": []],
      "availableHere": true,
      "availableOnCloud": true,
      "useWhenSignedOut": false,
      "keyVersion": "v-2",
      "rejectedAt": "2026-12-29T04:00:00Z",
      "rejectedReason": "Incorrect API key provided.",
    ])
    let rejectedSummary = try JSONDecoder().decode(AccountProviderKeySummary.self, from: rejectedData)
    XCTAssertFalse(rejectedSummary.useWhenSignedOut)
    XCTAssertEqual(rejectedSummary.keyVersion, "v-2")
    XCTAssertTrue(rejectedSummary.isRejected)
    XCTAssertEqual(rejectedSummary.effectiveRejectedReason, "Incorrect API key provided.")

    // providerApiKeyChoice: useWhenSignedOut == false blocks automatic fallback,
    // while explicit preferApiKey == true still works; rejected blocks both!
    let signedOutSlot = ProviderAccount(
      id: "codex", provider: "codex", label: "Codex", configHome: "/home/codex",
      isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: nil, signedIn: false
    )
    let manualOnlyAuto = providerApiKeyChoice(
      provider: .codex,
      accounts: [signedOutSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil,
      useWhenSignedOut: false,
      isRejected: false
    )
    XCTAssertFalse(manualOnlyAuto.inUse)
    XCTAssertTrue(manualOnlyAuto.manualOnly)
    XCTAssertFalse(manualOnlyAuto.rejected)

    let manualOnlyExplicit = providerApiKeyChoice(
      provider: .codex,
      accounts: [signedOutSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false, preferApiKey: true),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil,
      useWhenSignedOut: false,
      isRejected: false
    )
    XCTAssertTrue(manualOnlyExplicit.inUse)
    XCTAssertFalse(manualOnlyExplicit.manualOnly)

    let rejectedExplicit = providerApiKeyChoice(
      provider: .codex,
      accounts: [signedOutSlot],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false, preferApiKey: true),
      keyAvailableHere: true,
      keysLoading: false,
      keysError: nil,
      useWhenSignedOut: true,
      isRejected: true
    )
    XCTAssertFalse(rejectedExplicit.inUse)
    XCTAssertTrue(rejectedExplicit.rejected)
    XCTAssertFalse(rejectedExplicit.missing)

    // Cloud badge: rejected and manual-only keys never show "New chats".
    let cloudRejected = cloudApiKeyCardState(
      availableOnCloud: true, isAntigravity: false, useForCloudChats: true, isRejected: true
    )
    XCTAssertNil(cloudRejected.activeBadge)
    let cloudManual = cloudApiKeyCardState(
      availableOnCloud: true, isAntigravity: false, useForCloudChats: false, isRejected: false
    )
    XCTAssertNil(cloudManual.activeBadge)

    // saveAccountProviderApiKey & setProviderApiKeyWhere forward useWhenSignedOut,
    // and testProviderApiKey decodes result and refreshes persisted rejection live.
    let revision = String(repeating: "a", count: 32)
    var listResponse: [[String: Any]] = [[
      "provider": "anthropic",
      "credentialId": "default",
      "label": "Claude Code",
      "maskedTail": "••••1234",
      "where": ["mode": "everywhere", "machines": []],
      "availableHere": true,
      "availableOnCloud": true,
      "useWhenSignedOut": false,
      "keyVersion": revision,
    ]]
    let host = SignInTestHost { action, args in
      switch action {
      case "ai.saveAccountProviderApiKey":
        XCTAssertEqual(args["useWhenSignedOut"] as? Bool, false)
        return listResponse[0]
      case "ai.setProviderApiKeyWhere":
        XCTAssertEqual(args["useWhenSignedOut"] as? Bool, true)
        XCTAssertEqual(args["expectedKeyVersion"] as? String, revision)
        XCTAssertEqual(args["useForCloudChats"] as? Bool, true)
        listResponse[0]["useWhenSignedOut"] = true
        listResponse[0]["useForCloudChats"] = true
        return listResponse[0]
      case "ai.testProviderApiKey":
        listResponse[0]["rejectedAt"] = "2026-12-29T04:10:00Z"
        listResponse[0]["rejectedReason"] = "Invalid x-api-key"
        return [
          "ok": false,
          "kind": "invalid",
          "message": "Invalid x-api-key",
          "keyVersion": revision,
        ]
      case "ai.listAccountProviderApiKeys":
        return listResponse
      default:
        return [:]
      }
    }

    let store = AccountProviderKeysStore()
    let saved = await store.save(
      provider: .anthropic, key: "sk-ant-test-1234", label: "Claude Code",
      whereScope: .everywhere, useWhenSignedOut: false, using: host
    )
    XCTAssertEqual(saved?.useWhenSignedOut, false)

    let unconfirmed = await store.setWhere(
      provider: .anthropic, whereScope: .everywhere, useForCloudChats: true, using: host
    )
    XCTAssertNil(unconfirmed)
    let updated = await store.setWhere(
      provider: .anthropic, whereScope: .everywhere, useWhenSignedOut: true,
      useForCloudChats: true, expectedKeyVersion: CloudKeyVersion(saved?.keyVersion), using: host
    )
    XCTAssertEqual(updated?.useWhenSignedOut, true)
    XCTAssertEqual(updated?.startsCloudChats, true)

    let testResult = await store.testProviderApiKey(provider: .anthropic, using: host)
    XCTAssertEqual(testResult, ProviderKeyTestResult(ok: false, kind: .invalid, message: "Invalid x-api-key", keyVersion: revision))
    XCTAssertEqual(testResult?.displayTone, .crit)
    XCTAssertTrue(store.summary(for: .anthropic)?.isRejected == true)
    XCTAssertEqual(store.summary(for: .anthropic)?.effectiveRejectedReason, "Invalid x-api-key")

    // Quota and network results decode cleanly with warn tone (non-rejection).
    let quotaData = try JSONSerialization.data(withJSONObject: [
      "ok": false, "kind": "quota", "message": "Credit balance too low",
    ])
    let quotaResult = try JSONDecoder().decode(ProviderKeyTestResult.self, from: quotaData)
    XCTAssertEqual(quotaResult.kind, .quota)
    XCTAssertEqual(quotaResult.displayTone, .warn)

    let okData = try JSONSerialization.data(withJSONObject: [
      "ok": true, "kind": "ok", "keyVersion": "v-3",
    ])
    let okResult = try JSONDecoder().decode(ProviderKeyTestResult.self, from: okData)
    XCTAssertTrue(okResult.ok)
    XCTAssertEqual(okResult.kind, .ok)
    XCTAssertEqual(okResult.displayTone, .ok)
    XCTAssertEqual(okResult.keyVersion, "v-3")
  }

  // MARK: - Shared keys: whose they are and when an answer still counts

  /// A computer that answers a read only when the test says so, oldest first,
  /// to put a slow answer after a newer one. A write in `writes` ends at once.
  private final class GatedHost: ProviderAccountsHost {
    var supportsProviderAccounts: Bool { true }
    var canChangeProviderAccounts: Bool { true }
    var providerAccountsConnected: Bool { true }
    private let writes: [String: Any]
    private var pending: [CheckedContinuation<Any, Never>] = []
    private var waiting: (count: Int, continuation: CheckedContinuation<Void, Never>)?

    init(writes: [String: Any] = [:]) { self.writes = writes }

    func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
      if let written = writes[action] { return written }
      return await withCheckedContinuation { continuation in
        pending.append(continuation)
        if let waiting, pending.count >= waiting.count {
          self.waiting = nil
          waiting.continuation.resume()
        }
      }
    }

    func waitUntilAsked(_ count: Int = 1) async {
      guard pending.count < count else { return }
      await withCheckedContinuation { waiting = (count, $0) }
    }

    func reply(_ value: Any) { pending.removeFirst().resume(returning: value) }
  }

  private func keyRow(_ tail: String, provider: String = "anthropic", extra: [String: Any] = [:]) -> [String: Any] {
    [
      "provider": provider, "credentialId": "default", "label": "Key", "maskedTail": tail,
      "where": ["mode": "everywhere", "machines": []], "availableHere": true, "availableOnCloud": true,
    ].merging(extra) { _, new in new }
  }

  private func decodedKey(_ row: [String: Any]) throws -> AccountProviderKeySummary {
    try JSONDecoder().decode(AccountProviderKeySummary.self, from: JSONSerialization.data(withJSONObject: row))
  }

  func testKeptSeparateComputerGetsAKeyOnlyByName() throws {
    func machine(_ key: String, _ extra: [String: Any]) throws -> AccountMachine {
      let row = ["machineKey": key, "name": key, "platform": "darwin", "online": true].merging(extra) { _, new in new }
      return try JSONDecoder().decode(AccountMachine.self, from: JSONSerialization.data(withJSONObject: row))
    }
    let options = try [
      machine("work", ["keptSeparate": true]), machine("home", ["keptSeparate": false]),
      // An older directory omits it, and a malformed one must not drop the computer.
      machine("old", [:]), machine("odd", ["keptSeparate": "yes"]),
    ].map { IntegrationMachineOption(key: $0.machineKey, machine: $0) }
    XCTAssertEqual(options.map(\.keptSeparate), [true, false, false, false])

    let everywhere = IntegrationWhereScope.everywhere
    let except = IntegrationWhereScope(whereMode: .except, machines: ["work"])
    let only = IntegrationWhereScope(whereMode: .only, machines: ["home"])
    XCTAssertFalse(everywhere.allowsMachine(options[0]))
    XCTAssertTrue(everywhere.allowsMachine(options[1]))
    // "Use here" can't work where the scope has to name the computer.
    XCTAssertTrue(everywhere.needsExplicitName(for: "work", in: options))
    XCTAssertTrue(except.needsExplicitName(for: "work", in: options))
    XCTAssertFalse(only.needsExplicitName(for: "work", in: options))
    XCTAssertFalse(everywhere.needsExplicitName(for: "home", in: options))
    XCTAssertTrue(only.addingMachine("work").allowsMachine(options[0]))
  }

  /// Antigravity names the key as its method when nothing else is signed in, so
  /// a key kept for manual use runs new chats only after a person picked it.
  func testAntigravityManualKeyStartsNewChatsOnlyWhenPicked() throws {
    func state(recorded: String?) throws -> AntigravityComputerState {
      var raw: [String: Any] = ["signedIn": true, "effectiveMethod": "gemini-api-key"]
      raw["recordedMethod"] = recorded
      return try XCTUnwrap(AntigravityComputerState(raw))
    }
    let automatic = try decodedKey(keyRow("••••1", provider: "antigravity-gemini"))
    let manual = try decodedKey(keyRow("••••1", provider: "antigravity-gemini", extra: ["useWhenSignedOut": false]))
    let rejected = try decodedKey(keyRow("••••1", provider: "antigravity-gemini", extra: ["rejectedAt": "2026-12-29T00:00:00Z"]))
    let reported = try state(recorded: nil)
    let picked = try state(recorded: "gemini-api-key")

    XCTAssertTrue(reported.startsNewChats(on: automatic, signedIn: true, isCloudComputer: false))
    XCTAssertFalse(reported.startsNewChats(on: manual, signedIn: true, isCloudComputer: false))
    XCTAssertTrue(picked.startsNewChats(on: manual, signedIn: true, isCloudComputer: false))
    // A cloud computer records the method by itself: nobody picked it there.
    XCTAssertFalse(picked.startsNewChats(on: manual, signedIn: true, isCloudComputer: true))
    XCTAssertFalse(picked.startsNewChats(on: automatic, signedIn: true, isCloudComputer: true))
    let cloud = try decodedKey(keyRow("••••1", provider: "antigravity-gemini",
      extra: ["useWhenSignedOut": false, "useForCloudChats": true]))
    XCTAssertTrue(reported.startsNewChats(on: cloud, signedIn: false, isCloudComputer: true))
    XCTAssertFalse(picked.startsNewChats(on: rejected, signedIn: true, isCloudComputer: false))
    XCTAssertFalse(picked.startsNewChats(on: automatic, signedIn: false, isCloudComputer: false))
  }

  /// A computer with a different key of its own runs on that key and its
  /// settings; the account's rejection is about the account's key.
  func testLocalKeyThatDiffersUsesItsOwnHintAndSettings() async throws {
    let host = FakeHost(responses: [
      "ai.listAccountProviderApiKeys": [keyRow("••••acct", extra: [
        "localDiffers": true, "localKeyHint": "••••mine", "rejectedAt": "2026-12-29T00:00:00Z",
      ])],
      "ai.listProviderApiKeys": [["credentialId": "default", "source": "store", "label": "Mine", "useWhenSignedOut": false]],
    ])
    let store = AccountProviderKeysStore(currentUserId: { "u1" })
    await store.load(using: host)
    let account = try XCTUnwrap(store.summary(for: .anthropic))
    XCTAssertEqual(account.localDiffers, true)
    XCTAssertEqual(account.localKeyHint, "••••mine")

    let here = account.keyInUse(isCloud: false)
    XCTAssertEqual(here.localDiffers, true)
    XCTAssertEqual(here.maskedTail, "••••mine")
    XCTAssertEqual(here.label, "Mine")
    XCTAssertFalse(here.isRejected)
    XCTAssertFalse(here.useWhenSignedOut)

    let cloud = account.keyInUse(isCloud: true)
    XCTAssertNil(cloud.localDiffers)
    XCTAssertEqual(cloud.maskedTail, "••••acct")
    XCTAssertTrue(cloud.isRejected)

    // A test or a delete for the cloud must not reach this computer's own key.
    XCTAssertFalse(cloud.canTest)
    XCTAssertTrue(here.canTest)
    host.responses["ai.removeProviderApiKey"] = ["removed": true]
    func removeArgs(_ row: [String: Any], fromCloud: Bool) async -> [String: Any]? {
      host.responses["ai.listAccountProviderApiKeys"] = [row]
      await store.load(using: host)
      let removed = await store.remove(provider: .anthropic, fromCloud: fromCloud, using: host)
      XCTAssertTrue(removed)
      return host.calls.last { $0.action == "ai.removeProviderApiKey" }?.args
    }
    let differs = keyRow("••••acct", extra: ["localDiffers": true, "localKeyHint": "••••mine"])
    let fromCloud = await removeArgs(differs, fromCloud: true)
    XCTAssertEqual(fromCloud?["accountOnly"] as? Bool, true)
    // Nor from a page that showed no key of this computer.
    for cloudPage in [true, false] {
      let notHere = await removeArgs(keyRow("••••acct", extra: ["availableHere": false]), fromCloud: cloudPage)
      XCTAssertEqual(notHere?["accountOnly"] as? Bool, true)
    }
    // The same key on both, or a delete on the computer itself, is a full delete.
    // The host keeps a different key unless the field says false.
    let sameKey = await removeArgs(keyRow("••••acct"), fromCloud: true)
    XCTAssertEqual(sameKey?["accountOnly"] as? Bool, false)
    let onComputer = await removeArgs(differs, fromCloud: false)
    XCTAssertEqual(onComputer?["accountOnly"] as? Bool, false)

    // An older host sends neither field.
    XCTAssertNil(try decodedKey(keyRow("••••old")).localDiffers)
  }

  private func inventory(tokens: Int) -> [String: Any] {
    ["provider": "codex", "coverage": "good", "listedTokens": tokens, "items": []]
  }

  private func shownTokens(_ store: ProviderContextInventoryStore) -> Int? {
    if case .loaded(let inventory) = store.state { return inventory.listedTokens }
    return nil
  }

  /// The inventory names a project's files: it must never show for another
  /// project or another DAEX account, from the cache or from a slow answer.
  func testStartingContextStaysWithItsProjectAndAccount() async {
    var user = "u1"
    let store = ProviderContextInventoryStore(currentUserId: { user })
    let computer = "m-\(UUID().uuidString)"
    let empty = FakeHost(responses: ["ai.getProviderContextInventory": NSNull()])
    await store.load(providerId: "codex", computerId: computer, projectId: "a", host: FakeHost(responses: [
      "ai.getProviderContextInventory": inventory(tokens: 100),
    ]))
    XCTAssertEqual(shownTokens(store), 100)
    await store.load(providerId: "codex", computerId: computer, projectId: "b", host: empty)
    XCTAssertEqual(store.state, .unsupported)
    user = "u2"
    await store.load(providerId: "codex", computerId: computer, projectId: "a", host: empty)
    XCTAssertEqual(store.state, .unsupported)
    // The first owner still has it, with no new read.
    user = "u1"
    await store.load(providerId: "codex", computerId: computer, projectId: "a", host: empty)
    XCTAssertEqual(shownTokens(store), 100)

    let slow = GatedHost()
    let refresh = Task { await store.load(providerId: "codex", computerId: computer, projectId: "a", host: slow, force: true) }
    await slow.waitUntilAsked()
    await store.load(providerId: "codex", computerId: computer, projectId: "c", host: FakeHost(responses: [
      "ai.getProviderContextInventory": inventory(tokens: 300),
    ]))
    slow.reply(inventory(tokens: 999))
    await refresh.value
    XCTAssertEqual(shownTokens(store), 300)
  }

  func testKeysNeverComeFromAnotherComputerOrAccount() async throws {
    var user = "u1"
    let store = AccountProviderKeysStore(currentUserId: { user })
    let slow = GatedHost()
    let fast = FakeHost(responses: ["ai.listAccountProviderApiKeys": [keyRow("••••fast")]])

    // An outage, including after a previously empty read, never confirms absence.
    let retry = FakeHost(responses: [:])
    await store.load(using: retry)
    XCTAssertFalse(store.canAddKey(.anthropic, using: retry))
    retry.responses["ai.listAccountProviderApiKeys"] = [[String: Any]]()
    await store.load(using: retry)
    XCTAssertTrue(store.canAddKey(.anthropic, using: retry))
    XCTAssertFalse(store.canAddKey(.anthropic, using: fast))
    for issue in ["unreadable", "separate_cloud_key"] {
      retry.responses["ai.listAccountProviderApiKeys"] = [
        keyRow("••••held", extra: ["settingsIssue": issue]), keyRow("••••ok", provider: "openai"),
      ]
      await store.load(using: retry)
      XCTAssertFalse(store.canAddKey(.anthropic, using: retry))
      XCTAssertNil(store.summary(for: .anthropic))
      XCTAssertNotNil(store.keyReadError(for: .anthropic))
      XCTAssertNotNil(store.summary(for: .openai))
    }
    retry.responses.removeAll()
    await store.load(using: retry)
    XCTAssertFalse(store.canAddKey(.anthropic, using: retry))

    // The person changed the computer while the first one still read.
    let first = Task { await store.load(using: slow) }
    await slow.waitUntilAsked()
    await store.load(using: fast)
    slow.reply([keyRow("••••slow")])
    await first.value
    XCTAssertEqual(store.summary(for: .anthropic)?.maskedTail, "••••fast")
    XCTAssertFalse(store.loading)

    // A write ends while an older read still runs: the old list is dropped and read again.
    let busy = GatedHost(writes: ["ai.setProviderApiKeyWhere": keyRow("••••new")])
    let older = Task { await store.load(using: busy) }
    await busy.waitUntilAsked()
    let write = Task { await store.setWhere(provider: .anthropic, whereScope: .everywhere, using: busy) }
    await busy.waitUntilAsked(2)
    busy.reply([keyRow("••••before")])
    await older.value
    XCTAssertEqual(store.summary(for: .anthropic)?.maskedTail, "••••new")
    busy.reply([keyRow("••••new"), keyRow("••••openai", provider: "openai")])
    _ = await write.value
    XCTAssertEqual(store.summary(for: .openai)?.maskedTail, "••••openai")

    // An older computer can't list keys, so it shows none, not the last computer's.
    let old = SignInTestHost { _, _ in
      throw NSError(domain: "ADE", code: 15, userInfo: ["ADEErrorCode": "unsupported_action"])
    }
    await store.load(using: old)
    XCTAssertTrue(store.unsupported)
    XCTAssertFalse(store.loaded)
    XCTAssertNil(store.summary(for: .anthropic))

    // Another person signed in during the read.
    let shared = GatedHost()
    let read = Task { await store.load(using: shared) }
    await shared.waitUntilAsked()
    user = "u2"
    shared.reply([keyRow("••••u1")])
    await read.value
    XCTAssertNil(store.summary(for: .anthropic))
    XCTAssertFalse(store.loading)

    // Nor do they inherit what the first person put away.
    user = "u1"
    let target = "t-\(UUID().uuidString)"
    store.dismissMuted(provider: .anthropic, targetId: target)
    XCTAssertTrue(store.isMutedDismissed(provider: .anthropic, targetId: target))
    user = "u2"
    XCTAssertFalse(store.isMutedDismissed(provider: .anthropic, targetId: target))
    store.clearDismissals(for: .anthropic)
    user = "u1"
    XCTAssertTrue(store.isMutedDismissed(provider: .anthropic, targetId: target))
    store.clearDismissals(for: .anthropic)
    XCTAssertFalse(store.isMutedDismissed(provider: .anthropic, targetId: target))
  }

  /// An older host saves the key and drops "manual only": that key could then
  /// bill a person who kept it back, so the save must not read as a success.
  func testManualOnlyDroppedByAnOlderHostIsAnError() async {
    let older = FakeHost(responses: [
      "ai.saveAccountProviderApiKey": keyRow("••••1"), "ai.setProviderApiKeyWhere": keyRow("••••1"),
    ])
    let store = AccountProviderKeysStore(currentUserId: { "u1" })
    let saved = await store.save(provider: .anthropic, key: "fake-key", label: nil, whereScope: .everywhere, useWhenSignedOut: false, using: older)
    XCTAssertNil(saved)
    XCTAssertNotNil(store.errorMessage)
    // The key itself is saved, so the page shows it.
    XCTAssertNotNil(store.summary(for: .anthropic))
    let moved = await store.setWhere(provider: .anthropic, whereScope: .everywhere, useWhenSignedOut: false, using: older)
    XCTAssertNil(moved)
    XCTAssertNotNil(store.errorMessage)

    let current = FakeHost(responses: ["ai.saveAccountProviderApiKey": keyRow("••••1", extra: ["useWhenSignedOut": false])])
    let kept = await store.save(provider: .anthropic, key: "fake-key", label: nil, whereScope: .everywhere, useWhenSignedOut: false, using: current)
    XCTAssertEqual(kept?.useWhenSignedOut, false)
    XCTAssertNil(store.errorMessage)
  }

  /// A billed Cloud choice must identify the same eligible key through first admission.
  func testCloudKeyRoutesFollowTheServersVerdictsForNewChats() throws {
    func signIns(_ rows: String, unknown: Bool = false) throws -> CloudAccountSignIns {
      try JSONDecoder().decode(CloudAccountSignIns.self, from: Data(#"{"signIns":[\#(rows)],"unknown":\#(unknown)}"#.utf8))
    }
    let codexRejected = #"{"id":"codex","providers":["codex"],"saved":true,"useWhenSignedOut":true,"rejectedAt":"2026-12-29T04:00:00Z","eligibleForAutomaticUse":false,"eligibleForExplicitUse":false}"#
    let codexManual = #"{"id":"codex","providers":["codex"],"saved":true,"keyVersion":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","useWhenSignedOut":false,"eligibleForAutomaticUse":false,"eligibleForExplicitUse":true}"#
    let codexAutomatic = #"{"id":"codex","providers":["codex"],"saved":true,"keyVersion":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","useWhenSignedOut":true,"useForCloudChats":true,"eligibleForAutomaticUse":true,"eligibleForExplicitUse":true}"#
    let claudeSaved = #"{"id":"claude","providers":["claude"],"saved":true,"keyVersion":"vault:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","useForCloudChats":true,"eligibleForAutomaticUse":true,"eligibleForExplicitUse":true}"#
    let codexOlder = #"{"id":"codex","providers":["codex"],"saved":true}"#

    func decision(_ rows: String, provider: String = "codex", explicit: Bool = false, cli: Bool = false) throws -> WorkCloudChatRoute {
      WorkCloudChatRoute.resolve(onCloud: true, provider: provider, credentialId: explicit ? "default" : nil,
                                 keyState: try signIns(rows).launchKeyState(provider), cli: cli)
    }
    XCTAssertEqual(try decision(codexRejected, explicit: true), .rejected)
    XCTAssertEqual(try decision(codexRejected), .rejected)
    // An existing Cloud computer can offer a named CLI account. Switching
    // to it cancels the previous one-chat key, even on a key-capable model.
    for provider in ["codex", "claude"] {
      let pickedAccount = WorkCloudChatRoute.credential(
        onCloud: true, provider: provider, cli: false, modelCredential: "default",
        accountId: "work", choseKey: true, choseGoogle: false
      )
      XCTAssertNil(pickedAccount)
      XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: provider, credentialId: pickedAccount,
        keyState: .automatic, accountId: "work"), .chooseKey)
      XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: provider, credentialId: pickedAccount,
        keyState: .automatic, cli: true, accountId: "work"), .ready)
      XCTAssertEqual(WorkCloudChatRoute.credential(onCloud: true, provider: provider, cli: false,
        modelCredential: nil, choseKey: true, choseGoogle: false), "default")
    }
    XCTAssertNil(WorkCloudChatRoute.credential(onCloud: true, provider: "antigravity", cli: false,
      modelCredential: "default", choseKey: false, choseGoogle: true))
    XCTAssertEqual(try decision(codexRejected, explicit: true, cli: true), .rejected)
    XCTAssertEqual(try decision(codexManual), .chooseKey)
    XCTAssertEqual(try decision(codexManual, explicit: true), .ready)
    XCTAssertEqual(try decision(codexAutomatic), .ready)
    XCTAssertEqual(try decision(codexOlder), .unknown)
    XCTAssertEqual(try decision(codexOlder, explicit: true), .unknown)
    let revision = String(repeating: "a", count: 32)
    let confirmed = try signIns(codexManual).launchKeyVersion("codex")
    XCTAssertEqual(confirmed?.value, revision)
    XCTAssertNotEqual(confirmed, try signIns(codexAutomatic).launchKeyVersion("codex"))
    XCTAssertNil(try signIns(codexAutomatic, unknown: true).launchKeyVersion("codex"))
    XCTAssertEqual(try decision(codexManual + "," + codexAutomatic, explicit: true), .unknown)
    XCTAssertEqual(try decision(codexManual.replacingOccurrences(of: revision, with: "invalid"), explicit: true), .unknown)
    XCTAssertEqual(try decision(claudeSaved, provider: "claude"), .ready)
    XCTAssertEqual(try decision(""), .cliOnly)
    XCTAssertEqual(try decision("", explicit: true), .missing)
    XCTAssertEqual(try signIns(codexAutomatic, unknown: true).keyState("codex"), .unknown)
    XCTAssertEqual(try decision(claudeSaved + "," + codexRejected, provider: "claude", explicit: true), .ready)
    XCTAssertEqual(try decision(#"{"id":"claude","providers":["claude"],"saved":true,"eligibleForExplicitUse":false}"#, provider: "claude", explicit: true), .unknown)

    // Subscription CLI only: a plain Claude or Codex Chat on Cloud needs a usable key, while the CLI runs on the subscription whatever the key's state.
    XCTAssertEqual(try decision("", provider: "claude", cli: true), .ready)
    XCTAssertEqual(try decision(claudeSaved, provider: "claude", cli: true), .ready)
    XCTAssertEqual(try decision(codexManual, cli: true), .ready)
    XCTAssertEqual(try decision(codexRejected, cli: true), .ready)
    XCTAssertEqual(try decision(codexAutomatic, cli: true), .ready)

    // Gemini on Cloud: plain Chat is Google sign-in with or without a key; only a picked key is checked, and a rejected one never falls back.
    let geminiSaved = #"{"id":"antigravity","providers":["antigravity"],"saved":true,"keyVersion":"dddddddddddddddddddddddddddddddd","useForCloudChats":false,"eligibleForAutomaticUse":false,"eligibleForExplicitUse":true}"#
    let geminiRejected = #"{"id":"antigravity","providers":["antigravity"],"saved":true,"rejectedAt":"2026-12-29T04:00:00Z","eligibleForAutomaticUse":false,"eligibleForExplicitUse":false}"#
    XCTAssertEqual(try decision("", provider: "antigravity"), .ready)
    XCTAssertEqual(try decision(geminiSaved, provider: "antigravity"), .ready)
    XCTAssertEqual(try decision(geminiRejected, provider: "antigravity"), .ready)
    XCTAssertEqual(try decision(geminiSaved, provider: "antigravity", explicit: true), .ready)
    XCTAssertEqual(try decision(geminiRejected, provider: "antigravity", explicit: true), .rejected)
    XCTAssertEqual(try decision("", provider: "antigravity", explicit: true), .missing)
  }
}
