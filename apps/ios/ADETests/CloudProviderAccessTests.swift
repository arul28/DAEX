import XCTest
@testable import ADE

@MainActor
final class CloudProviderAccessTests: XCTestCase {
  /// A new Cloud computer is signed in to exactly the saved accounts whose sign-in works, and to none of them while that
  /// provider's switch is off. Only then does a new Cloud chat stay off the free default.
  func testSavedSubscriptionsFollowTheServersSwitches() throws {
    func signIns(claude: Bool, codex: Bool, codexEnded: Bool = false) throws -> CloudAccountSignIns {
      try JSONDecoder().decode(CloudAccountSignIns.self, from: Data(#"""
      {"signIns":[{"id":"claude-setup","providers":[],"enabled":\#(claude),"saved":false,
        "accounts":[{"id":"claude-cloud-work1234","name":"Work","savedAt":1},{"id":"../escape","name":"Bad"},{"id":"codex-cloud-work1234","name":"Other"}]},
       {"id":"codex-plan","providers":[],"enabled":\#(codex),"saved":true,"name":"me@example.com","needsSignIn":\#(codexEnded),
        "accounts":[{"id":"codex-cloud-gone1234","name":"old@example.com","needsSignIn":true}]}],
       "unknown":false,"carried":{"claude":false,"codex":false}}
      """#.utf8))
    }
    let on = try signIns(claude: true, codex: true)
    XCTAssertEqual(on.planRow(.claude)?.accounts.map(\.id), ["claude-cloud-work1234"])
    XCTAssertTrue(on.newComputerSignsIn("claude", selectionId: "account:claude-cloud-work1234"))
    XCTAssertFalse(on.newComputerSignsIn("claude", selectionId: "account:claude"))
    XCTAssertFalse(on.newComputerSignsIn("claude", selectionId: "account:claude-cloud-gone1234"))
    XCTAssertTrue(on.newComputerSignsIn("codex", selectionId: "account:codex"))
    XCTAssertFalse(on.newComputerSignsIn("codex", selectionId: "account:codex-cloud-gone1234"), "ChatGPT ended it")
    XCTAssertEqual(workCloudNothingSignedIn(WorkCloudSignInFacts(on)), false)

    // Each switch answers for its own provider only.
    let claudeOnly = try signIns(claude: true, codex: false)
    XCTAssertTrue(claudeOnly.planRuns(.claude))
    XCTAssertFalse(claudeOnly.newComputerSignsIn("codex", selectionId: "account:codex"))
    let off = try signIns(claude: false, codex: false)
    XCTAssertFalse(off.newComputerSignsIn("claude", selectionId: "account:claude-cloud-work1234"))
    XCTAssertEqual(workCloudNothingSignedIn(WorkCloudSignInFacts(off)), true, "a saved sign-in that can't run is not one")
    XCTAssertFalse(try signIns(claude: false, codex: true, codexEnded: true).planRuns(.codex))

    // A Cloud chat moves from an API key to the subscription only while that runs in Chat.
    let toPlan = AgentChatUpdateSessionRequest(
      sessionId: "chat-1", modelId: "anthropic/claude-opus-5", connection: ChatSessionConnection(id: "account:claude")
    )
    XCTAssertNoThrow(try toPlan.validateConnection(isCloud: true, target: .claude, currentCloudVersion: nil, cloudPlanOn: true))
    XCTAssertThrowsError(try toPlan.validateConnection(isCloud: true, target: .claude, currentCloudVersion: nil))

    for plan in CloudPlanProvider.allCases {
      XCTAssertEqual(CloudPlanAccount.provider(of: CloudPlanAccount.newId(plan)), plan)
      XCTAssertEqual(plan.savedId(for: nil), plan.mainId)
      XCTAssertNil(plan.savedId(for: "work"), "an account made on the computer itself")
    }

    // Unknown vault responses never turn plans on, and an enabled plan without a chosen account still blocks while the API key check is unknown.
    let store = AccountCloudLaunchStore.shared
    store.reset()
    defer { store.reset() }
    let unknownOn = try JSONDecoder().decode(CloudAccountSignIns.self, from: Data(#"""
    {"signIns":[{"id":"claude-setup","providers":[],"enabled":true,"saved":true}],"unknown":true}
    """#.utf8))
    store.noteAccountSignIns(unknownOn, readAt: store.signInsStamp())
    XCTAssertFalse(CloudPlan.isOn("claude"), "unknown sign-ins response must not claim a plan is on")
    store.noteAccountSignIns(on, readAt: store.signInsStamp())
    XCTAssertTrue(CloudPlan.isOn("claude"))
    XCTAssertEqual(
      WorkCloudChatRoute.resolve(onCloud: true, provider: "claude", credentialId: nil, keyState: .unknown, cli: false, accountId: nil),
      .unknown,
      "must not risk silent automatic Cloud API key billing while key state is unknown"
    )
    XCTAssertEqual(
      WorkCloudChatRoute.resolve(onCloud: true, provider: "claude", credentialId: nil, keyState: .unknown, cli: false, accountId: "claude"),
      .ready
    )
    let brokenCloudAccount = ProviderAccount(
      id: "codex-cloud-work1234", provider: "codex", label: "Work", configHome: "/tmp/codex",
      isDefault: false, createdAt: "2026-01-01T00:00:00Z", account: nil,
      signedIn: false, cloudToken: true, loginBroken: true, sameLoginAs: nil
    )
    XCTAssertFalse(brokenCloudAccount.canTakeChats, "a broken Cloud plan login must not appear usable")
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

  /// The server's `needsPastedCode` decides the code field; only a server that
  /// doesn't say falls back to the kind. The flag going off is the same attempt.
  func testASignInTakesACodeOnlyWhileTheServerAsksForOne() throws {
    func signIn(_ extra: String) throws -> CloudLaunchSignIn {
      try JSONDecoder().decode(CloudLaunchSignIn.self, from: Data(#"{"provider":"antigravity","jobId":"a_1"\#(extra)}"#.utf8))
    }
    let asks = try signIn(#","kind":"url_paste","needsPastedCode":true"#)
    let taken = try signIn(#","kind":"url_paste","needsPastedCode":false"#)
    XCTAssertTrue(asks.needsPastedCode)
    XCTAssertFalse(taken.needsPastedCode)
    XCTAssertEqual(asks.attemptIdentity, taken.attemptIdentity)
    XCTAssertTrue(try signIn(#","kind":"url_paste""#).needsPastedCode)
    XCTAssertFalse(try signIn(#","kind":"device""#).needsPastedCode)
  }

  func testCloudBillingFailureKeepsProviderDetailsPrivateAndNeverAsksForOAuth() throws {
    let rejected = parseWorkChatTranscript("""
    {"sessionId":"chat-1","timestamp":"2026-10-01T00:00:00Z","sequence":1,"event":{"type":"system_notice","message":"Falling back from WebSockets: Incorrect API key provided: example-private-fragment"}}
    {"sessionId":"chat-1","timestamp":"2026-10-01T00:00:01Z","sequence":2,"event":{"type":"error","message":"401 invalid_api_key","detail":"example-private-fragment","errorInfo":{"agentCli":{"category":"unauthenticated","agent":"codex"}}}}
    """)
    XCTAssertNil(workLatestSignInFailure(rejected, provider: "codex"))
    XCTAssertFalse(String(describing: rejected).contains("example-private-fragment"))
    XCTAssertEqual(WorkCloudBillingHold.latest(in: rejected, sessionId: "chat-1", provider: "codex", onKey: true)?.reason, .rejectedKey)
    XCTAssertNil(WorkCloudBillingHold.latest(in: rejected, sessionId: "another", provider: "codex", onKey: true))
    let retried = rejected + parseWorkChatTranscript("""
    {"sessionId":"chat-1","timestamp":"2026-10-01T00:00:02Z","sequence":3,"event":{"type":"error","message":"ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session."}}
    """)
    XCTAssertEqual(WorkCloudBillingHold.latest(in: retried, sessionId: "chat-1", provider: "codex", onKey: false)?.reason, .subscription)
    XCTAssertNil(WorkCloudBillingHold.latest(in: retried, sessionId: "chat-1", provider: "codex", onKey: true))
    let recovered = retried + parseWorkChatTranscript("""
    {"sessionId":"chat-1","timestamp":"2026-10-01T00:00:03Z","sequence":4,"event":{"type":"done","status":"completed"}}
    """)
    XCTAssertNil(WorkCloudBillingHold.latest(in: recovered, sessionId: "chat-1", provider: "codex", onKey: false))
    let live = workPresentedChatFailure(message: "Denied", detail: "example-private-fragment",
                                        errorInfo: .object(["credentialFailure": .string("invalid_api_key")]))
    XCTAssertEqual(live.category, WorkBillingFailure.rejectedKey.rawValue)
    XCTAssertNil(live.technicalDetail)
  }

  func testSleepingChatKeepsOnlyTheSharedRouteAndConfirmationsEndWithTheAccount() throws {
    var row = try JSONDecoder().decode(RemoteRosterChat.self, from: Data("""
    {"id":"saved","laneId":"L","provider":"codex","toolType":"codex-chat","status":"running"}
    """.utf8))
    row.savedSettings = ["credentialId": .string("default")]
    XCTAssertEqual(row.rosterChatSummary?.credentialId, "default")
    row.savedSettings = ["credentialId": .string("machine-key")]
    XCTAssertNil(row.rosterChatSummary?.credentialId)

    let store = AccountCloudLaunchStore()
    let revision = String(repeating: "a", count: 32)
    store.confirmKeyVersion(revision, for: .openai)
    let first = try XCTUnwrap(store.keyConfirmations["codex"])
    XCTAssertEqual(first.version.value, revision)
    XCTAssertNil(store.keyConfirmations["claude"])
    store.confirmKeyVersion(revision, for: .openai)
    XCTAssertNotEqual(store.keyConfirmations["codex"]?.id, first.id)
    store.reset()
    XCTAssertTrue(store.keyConfirmations.isEmpty)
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

    // With its switch on, the subscription runs it, and a broken key the person didn't choose changes nothing.
    XCTAssertEqual(try BotRegistry.planBatch(create(cloud, claude), rows: [], planOn: { $0 == .claude }, keyState: { _ in .rejected }).count, 3)
    XCTAssertThrowsError(try BotRegistry.planBatch(create(cloud, claude), rows: [], planOn: { $0 == .codex }, keyState: { _ in .absent }))
    XCTAssertThrowsError(try BotRegistry.planBatch(create(cloud, claudeOnKey), rows: [], planOn: { _ in true }, keyState: { _ in .rejected }))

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

  private func decodeTestMachine(_ json: String) throws -> AccountMachine {
    try JSONDecoder().decode(AccountMachine.self, from: Data(json.utf8))
  }

  private func makeTestEntry(
    _ modelId: String, title: String, subtitle: String, provider: String, brandKey: String? = nil,
    tiers: [String] = ["medium", "high"], defaultEffort: String? = "medium", rawModelId: String? = nil,
    sourceId: String? = nil, sourceLabel: String? = nil, accountLabel: String? = nil,
    maskedAccountLabel: String? = nil, availability: WorkModelMentionDirectory.Availability = .ready,
    isDefaultPayer: Bool = false
  ) -> WorkModelMentionDirectory.Entry {
    WorkModelMentionDirectory.Entry(
      modelId: modelId, title: title, subtitle: subtitle, provider: provider, brandKey: brandKey ?? provider,
      reasoningTiers: tiers, defaultEffort: defaultEffort, isAvailable: true, rawModelId: rawModelId,
      sourceId: sourceId, sourceLabel: sourceLabel, accountLabel: accountLabel,
      maskedAccountLabel: maskedAccountLabel, availability: availability, isDefaultPayer: isDefaultPayer
    )
  }

  private func makeTestAccount(
    id: String, provider: String = "claude", label: String, email: String, plan: String = "Max", isDefault: Bool = false
  ) -> ProviderAccount {
    ProviderAccount(
      id: id, provider: provider, label: label, configHome: "/tmp/\(id)", isDefault: isDefault,
      createdAt: "2026-01-01T00:00:00Z", account: ProviderAccount.Identity(email: email, plan: plan),
      signedIn: true, loginBroken: false, sameLoginAs: nil
    )
  }

  private func makeEverywhereNativeKey(_ provider: String, revChar: String) -> NativeKeySource {
    NativeKeySource(
      nativeKeyRef: NativeKeyRef(provider: provider, credentialId: "default", revision: String(repeating: revChar, count: 64)),
      whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: [])
    )
  }

  func testMentionModelRefCanonicalWireParityAndFailClosedValidation() throws {
    let ref = WorkMentionConnection.MentionModelRef(
      reason: .otherMachine, harness: "claude", modelId: "anthropic/claude-opus-5",
      machines: [.init(machineKey: "mac-1", name: "MacBook Pro", online: true), .init(machineKey: "mac-2", name: "Studio", online: false)]
    )
    let token = try XCTUnwrap(WorkMentionConnection.encodeRef(ref))
    XCTAssertTrue(WorkMentionConnection.reserved(token))
    XCTAssertTrue(WorkMentionConnection.isRef(token))
    XCTAssertFalse(WorkMentionConnection.isBound(token))
    XCTAssertEqual(WorkMentionConnection.decodeRef(token), ref)
    XCTAssertEqual(WorkMentionConnection.recordedHarness(token), .claude)
    XCTAssertEqual(ref.badgeLabel, "on MacBook Pro +1")
    let twoOffline = WorkMentionConnection.MentionModelRef(
      reason: .otherMachine, harness: "claude", modelId: "anthropic/claude-opus-5",
      machines: [.init(machineKey: "mac-2", name: "Studio", online: false), .init(machineKey: "mac-3", name: "Mini", online: false)]
    )
    XCTAssertEqual(twoOffline.badgeLabel, "last seen on Studio +1")

    let expectedPayload = #"["other-machine","claude","anthropic/claude-opus-5",[["mac-1","MacBook Pro","online"],["mac-2","Studio","offline"]]]"#
    let expectedB64 = Data(expectedPayload.utf8).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    XCTAssertEqual(token, "pick.ref.v1.\(expectedB64).end")

    let mentions = WorkModelMentionDetector.mentions(in: "Use @model:\(token)?effort=high&perm=plan please." as NSString)
    XCTAssertEqual(mentions.count, 1)
    XCTAssertEqual(mentions.first?.modelId, token)
    XCTAssertEqual(mentions.first?.effort, "high")
    XCTAssertEqual(mentions.first?.permission, "plan")

    let signInRef = WorkMentionConnection.MentionModelRef(reason: .notSignedIn, harness: "codex", modelId: "openai/gpt-5.3-codex", machines: [])
    XCTAssertEqual(WorkMentionConnection.decodeRef(try XCTUnwrap(WorkMentionConnection.encodeRef(signInRef))), signInRef)
    XCTAssertNil(WorkMentionConnection.encodeRef(.init(reason: .notSignedIn, harness: "codex", modelId: "openai/gpt-5.3-codex", machines: [.init(machineKey: "mac-1", name: "Mac", online: true)])))
    XCTAssertNil(WorkMentionConnection.encodeRef(.init(reason: .otherMachine, harness: "codex", modelId: "openai/gpt-5.3-codex", machines: [])))
    XCTAssertNil(WorkMentionConnection.encodeRef(.init(reason: .notSignedIn, harness: "BadHarness!", modelId: "openai/gpt-5.3-codex", machines: [])))
    XCTAssertNil(WorkMentionConnection.encodeRef(.init(reason: .notSignedIn, harness: "claude", modelId: "pick.v1.nested.end", machines: [])))

    let cloudClaudeSub = try XCTUnwrap(WorkMentionConnection.encode(target: ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: .claude), selection: .account(.claude, instanceId: "claude"), modelId: "anthropic/claude-opus-5"))
    XCTAssertEqual(WorkMentionConnection.decodePick(cloudClaudeSub)?.modelId, "anthropic/claude-opus-5")
    let cloudClaudeKey = try XCTUnwrap(WorkMentionConnection.encode(target: ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: .claude), selection: .key(.anthropic, keyVersion: "rev-1"), modelId: "anthropic/claude-opus-5"))
    XCTAssertEqual(WorkMentionConnection.decodePick(cloudClaudeKey)?.selection.keyVersion, "rev-1")
    let cloudAntigravity = try XCTUnwrap(WorkMentionConnection.encode(target: ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: .antigravity), selection: .account(.antigravity, instanceId: "google"), modelId: "antigravity/gemini-2.5-pro"))
    XCTAssertEqual(WorkMentionConnection.decodePick(cloudAntigravity)?.target.harness, .antigravity)
  }

  func testCrossMachineAvailabilityRespectsKeptSeparateAndOfflineStateWithoutWaking() throws {
    let onlineMac = try decodeTestMachine(#"{"machineKey":"mac-online","name":"MacBook Pro","online":true,"sleepState":"awake","keptSeparate":false,"lastSeenAt":2000,"inventory":{"providers":[{"provider":"anthropic","accounts":1,"models":3},{"provider":"github-copilot","accounts":1,"models":2}],"presets":0}}"#)
    let sleepingMac = try decodeTestMachine(#"{"machineKey":"mac-asleep","name":"Studio Mac","online":true,"sleepState":"asleep","keptSeparate":true,"lastSeenAt":3000,"inventory":{"providers":[{"provider":"claude","accounts":1,"models":3}],"presets":0}}"#)
    let separateKeyMac = try decodeTestMachine(#"{"machineKey":"mac-separate","name":"Work Laptop","online":true,"sleepState":"awake","keptSeparate":true,"lastSeenAt":2500}"#)
    let sharedKeyMac = try decodeTestMachine(#"{"machineKey":"mac-shared","name":"Home Mini","online":true,"sleepState":"awake","keptSeparate":false,"lastSeenAt":1500}"#)
    let sharedOpenAiKey = NativeKeySource(nativeKeyRef: NativeKeyRef(provider: "openai", credentialId: "default", revision: "rev-1"), whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: []))

    let snapshot = WorkCrossMachineModelAvailability.Snapshot(
      currentMachineKey: "mac-current", currentIsCloud: false,
      machines: [sleepingMac, onlineMac, separateKeyMac, sharedKeyMac],
      apiConnections: [], nativeKeys: [sharedOpenAiKey], cloudSignIns: nil
    )
    let claudeMachines = snapshot.machines(forHarness: "claude", modelId: "anthropic/claude-opus-5")
    XCTAssertEqual(claudeMachines.map(\.machineKey), ["mac-online", "mac-asleep"])
    XCTAssertEqual(claudeMachines.map(\.online), [true, false])
    XCTAssertEqual(snapshot.machines(forHarness: "copilot", modelId: "copilot/gpt-5").map(\.machineKey), ["mac-online"])

    let codexKeys = Set(snapshot.machines(forHarness: "codex", modelId: "openai/gpt-5.3-codex").compactMap(\.machineKey))
    XCTAssertTrue(codexKeys.contains("mac-online") && codexKeys.contains("mac-shared"))
    XCTAssertFalse(codexKeys.contains("mac-separate") || codexKeys.contains("mac-asleep"))
  }

  func testModelMentionDeduplicationAndBareAtRanking() {
    let dir = WorkModelMentionDirectory()
    let opusPersonal = makeTestEntry("pick.v1.a.end", title: "Claude Opus 5", subtitle: "Claude Code", provider: "claude", rawModelId: "claude-opus-5", sourceId: "claude", sourceLabel: "Claude", accountLabel: "personal@example.com", maskedAccountLabel: "Account 1", availability: .ready, isDefaultPayer: true)
    let opusWork = makeTestEntry("pick.v1.b.end", title: "Claude Opus 5", subtitle: "Claude Code", provider: "claude", rawModelId: "claude-opus-5", sourceId: "claude", sourceLabel: "Claude", accountLabel: "work@example.com", maskedAccountLabel: "Account 2", availability: .ready)
    let opusApi = makeTestEntry("pick.v1.c.end", title: "Claude Opus 5", subtitle: "Claude Code · Anthropic API", provider: "claude", rawModelId: "claude-opus-5", sourceId: "anthropic", sourceLabel: "Anthropic API", accountLabel: "Anthropic key", maskedAccountLabel: "Anthropic API", availability: .apiKey)
    let otherMachineCodex = makeTestEntry("pick.ref.v1.other.end", title: "GPT-5.3 Codex", subtitle: "Codex", provider: "codex", rawModelId: "gpt-5.3-codex", availability: .otherMachine([.init(machineKey: "mac-1", name: "MacBook", online: true)]))
    let unsignedGemini = makeTestEntry("pick.ref.v1.unsigned.end", title: "Gemini 2.5 Pro", subtitle: "Antigravity", provider: "antigravity", tiers: [], defaultEffort: nil, rawModelId: "antigravity/gemini-2.5-pro", availability: .notSignedIn)
    dir.replace([opusWork, opusApi, opusPersonal, otherMachineCodex, unsignedGemini])

    let deduped = dir.deduplicatedMenuEntries
    XCTAssertEqual(deduped.count, 3)
    XCTAssertEqual(deduped.first { $0.provider == "claude" }?.modelId, "pick.v1.a.end")
    XCTAssertEqual(deduped.first { $0.provider == "claude" }?.alternateCount, 3)
    XCTAssertEqual(dir.options(forRawModelId: "claude-opus-5", provider: "claude").count, 3)
    XCTAssertEqual(WorkModelMentionDetector.rank(deduped, query: "").rows.map(\.modelId), ["pick.v1.a.end", "pick.ref.v1.other.end"])
    XCTAssertEqual(WorkModelMentionDetector.rank(deduped, query: "gemini").rows.map(\.modelId), ["pick.ref.v1.unsigned.end"])
    XCTAssertEqual(WorkComposerSuggestionSection.bareAtMenuOrder.first, .models)
    XCTAssertFalse(WorkComposerSuggestionSection.bareAtMenuOrder.contains(.files))
    XCTAssertFalse(WorkComposerSuggestionSection.bareAtMenuOrder.contains(.terminals))
    XCTAssertFalse(WorkComposerSuggestionSection.bareAtMenuOrder.contains(.mcpServers))
  }

  func testTagPickEncodesCloudCliAndCrossMachineRefsWithoutForgingBilling() throws {
    let cloudPlace = WorkPayerPlace(machineKey: IntegrationWhereScope.cloudKey, fleetKey: nil, name: Brand.cloudName, keptSeparate: .known(false), signedIn: true, waiting: false)
    var cloudClaudeModel = WorkModelOption(
      id: "anthropic/claude-opus-5", displayName: "Claude Opus 5", tier: .flagship, tagline: "", provider: "claude",
      reasoningEfforts: [AgentChatModelReasoningEffort(effort: "high", description: "")], defaultReasoningEffort: "high", isAvailable: true
    )
    cloudClaudeModel.payer = WorkPayerOption(
      harness: .claude, kind: .account, selection: .account(.claude, instanceId: "claude"),
      sourceLabel: "Claude", label: "Claude", isDefaultAccount: true,
      block: WorkPayerBlock(kind: .cliOnly, reason: "CLI only on Cloud")
    )
    let cloudSubPick = try XCTUnwrap(WorkModelMentionDirectory.tagPick(option: cloudClaudeModel, effort: "high", runtimeProvider: "claude", place: cloudPlace, crossMachine: nil))
    XCTAssertEqual(cloudSubPick.entry.availability, .ready)
    XCTAssertNil(cloudSubPick.entry.availability.badgeLabel)
    XCTAssertTrue(WorkMentionConnection.isBound(cloudSubPick.entry.modelId))
    XCTAssertFalse(cloudSubPick.token.contains("mode=cli"))

    var emailAccountModel = cloudClaudeModel
    emailAccountModel.payer = WorkPayerOption(harness: .claude, kind: .account, selection: .account(.claude, instanceId: "acct-1"), sourceLabel: "Claude", label: "secret@example.com", isDefaultAccount: true)
    let emailPick = try XCTUnwrap(WorkModelMentionDirectory.tagPick(
      option: emailAccountModel, effort: "high", runtimeProvider: "claude",
      place: WorkPayerPlace(machineKey: "mac-1", fleetKey: "mac-1", name: "Mac", keptSeparate: .known(false), signedIn: true, waiting: false), crossMachine: nil
    ))
    XCTAssertEqual(emailPick.entry.displayAccountHandle(masked: false), "secret@example.com")
    XCTAssertEqual(emailPick.entry.displayAccountHandle(masked: true), "Account")

    let mac = try decodeTestMachine(#"{"machineKey":"mac-pro","name":"Mac Pro","online":true,"sleepState":"awake","keptSeparate":false,"inventory":{"providers":[{"provider":"codex","accounts":1,"models":2}],"presets":0}}"#)
    let snapshot = WorkCrossMachineModelAvailability.Snapshot(currentMachineKey: IntegrationWhereScope.cloudKey, currentIsCloud: true, machines: [mac], apiConnections: [], nativeKeys: [], cloudSignIns: nil)
    let unavailableCodex = WorkModelOption(id: "openai/gpt-5.3-codex", displayName: "GPT-5.3 Codex", tier: .balanced, tagline: "", provider: "codex", isAvailable: false)
    let crossPick = try XCTUnwrap(WorkModelMentionDirectory.tagPick(option: unavailableCodex, effort: nil, runtimeProvider: "codex", place: cloudPlace, crossMachine: snapshot))
    XCTAssertTrue(WorkMentionConnection.isRef(crossPick.entry.modelId))
    let decodedCross = try XCTUnwrap(WorkMentionConnection.decodeRef(crossPick.entry.modelId))
    XCTAssertEqual(decodedCross.reason, .otherMachine)
    XCTAssertEqual(decodedCross.machines.first?.name, "Mac Pro")
  }

  func testDoubleAtModelsOnlyTriggerEdgeCasesAndCleanReplacement() throws {
    let bare = try XCTUnwrap(WorkComposerTriggerDetector.detect(in: "@@" as NSString, cursor: 2))
    XCTAssertEqual(bare.kind, .at)
    XCTAssertTrue(bare.modelsOnly)
    XCTAssertEqual(bare.query, "")
    XCTAssertEqual(bare.range, NSRange(location: 0, length: 2))
    XCTAssertEqual(bare.prefixLength, 2)

    let midSentence = try XCTUnwrap(WorkComposerTriggerDetector.detect(in: "Use @@neon" as NSString, cursor: 10))
    XCTAssertTrue(midSentence.modelsOnly)
    XCTAssertEqual(midSentence.query, "neon")
    XCTAssertEqual(midSentence.range, NSRange(location: 4, length: 6))

    let singleAt = try XCTUnwrap(WorkComposerTriggerDetector.detect(in: "Use @" as NSString, cursor: 5))
    XCTAssertFalse(singleAt.modelsOnly)
    XCTAssertEqual(singleAt.range, NSRange(location: 4, length: 1))

    for negative in ["user@example.com", "a@@b", "@@@", "use @@@neon", "@@a@b", "@@neon\nnext line"] {
      let ns = negative as NSString
      XCTAssertNil(WorkComposerTriggerDetector.detect(in: ns, cursor: ns.length), "should not trigger on: \(negative)")
    }

    let draftWithProse = "Ask @@Claude Opus 5 please review" as NSString
    let proseMatch = try XCTUnwrap(WorkComposerTriggerDetector.detect(in: draftWithProse, cursor: draftWithProse.length))
    let suggestion = WorkComposerSuggestion(
      id: "model:anthropic/claude-opus-5", kind: .at, title: "Claude Opus 5", subtitle: "Claude Code",
      insertText: "@model:anthropic/claude-opus-5?effort=high&perm=default", modelId: "anthropic/claude-opus-5", modelEffort: "high"
    )
    let commitMatch = WorkComposerTriggerDetector.matchForSelection(proseMatch, suggestion: suggestion)
    let replaced = draftWithProse.replacingCharacters(in: commitMatch.range, with: suggestion.insertText + " ")
    XCTAssertEqual(replaced, "Ask @model:anthropic/claude-opus-5?effort=high&perm=default please review")

    let openCodeEntry = makeTestEntry("opencode/openrouter/deepseek-r1", title: "DeepSeek R1", subtitle: "OpenCode · OpenRouter", provider: "opencode", brandKey: "deepseek")
    XCTAssertEqual(WorkModelMentionDetector.rank([openCodeEntry], query: "opencode", allowEmptyOrShortQuery: true).rows.map(\.modelId), ["opencode/openrouter/deepseek-r1"])
    XCTAssertEqual(WorkModelMentionDetector.rank([openCodeEntry], query: "d", allowEmptyOrShortQuery: true).rows.map(\.modelId), ["opencode/openrouter/deepseek-r1"])

    let opusEntry = makeTestEntry("pick.v1.eyJvcHVzIjp0cnVlfQ.end", title: "Claude Opus 5", subtitle: "Claude Code", provider: "claude", rawModelId: "anthropic/claude-opus-5")
    let sonnetEntry = makeTestEntry("pick.v1.b3B1c25lb24.end", title: "Claude Sonnet 4.5", subtitle: "OpenCode · OpenRouter", provider: "opencode", brandKey: "claude", tiers: ["medium"], rawModelId: "opencode/daex-11111111-1111-4111-8111-111111111111/claude-sonnet-4-5")
    let neonEntry = makeTestEntry("antigravity/gemini-4-neon", title: "Gemini 4 Neon", subtitle: "Antigravity", provider: "antigravity")
    XCTAssertEqual(WorkModelMentionDetector.rank([sonnetEntry, neonEntry, opusEntry], query: "opus", allowEmptyOrShortQuery: true).rows.map(\.title), ["Claude Opus 5"])
    XCTAssertEqual(WorkModelMentionDetector.rank([sonnetEntry, opusEntry, neonEntry], query: "neon", allowEmptyOrShortQuery: true).rows.map(\.title), ["Gemini 4 Neon"])
    XCTAssertEqual(WorkModelMentionDetector.rank([sonnetEntry, opusEntry, neonEntry], query: "opus 5", allowEmptyOrShortQuery: true).rows.map(\.title), ["Claude Opus 5"])

    let opus56 = makeTestEntry("anthropic/claude-opus-5-6", title: "Claude Opus 5.6", subtitle: "Claude Code", provider: "claude")
    let opus55 = makeTestEntry("anthropic/claude-opus-5-5", title: "Claude Opus 5.5", subtitle: "Claude Code", provider: "claude")
    XCTAssertEqual(WorkModelMentionDetector.rank([opus56, opus55, opusEntry], query: "opus", allowEmptyOrShortQuery: true).rows.map(\.title), ["Claude Opus 5.6", "Claude Opus 5.5", "Claude Opus 5"])

    let sonnetKey2 = makeTestEntry("pick.v1.key2.end", title: "Claude Sonnet 4.5", subtitle: "OpenCode · OpenRouter", provider: "opencode", brandKey: "claude", tiers: ["medium"], rawModelId: "opencode/daex-22222222-2222-4222-8222-222222222222/claude-sonnet-4-5")
    let openCodeDir = WorkModelMentionDirectory()
    openCodeDir.replace([sonnetEntry, sonnetKey2])
    XCTAssertEqual(openCodeDir.deduplicatedMenuEntries.count, 1)
    XCTAssertEqual(openCodeDir.options(forRawModelId: "opencode/daex-11111111-1111-4111-8111-111111111111/claude-sonnet-4-5", provider: "opencode").count, 2)
  }

  func testModelMentionTokenPurityPillSizingAndBrowseGuards() throws {
    XCTAssertEqual(WorkModelMentionDetector.formatToken(modelId: "anthropic/claude-opus-5", effort: "high", permission: "plan"), "@model:anthropic/claude-opus-5?effort=high&perm=plan")
    XCTAssertEqual(WorkModelMentionDetector.formatToken(modelId: "anthropic/claude-opus-5", effort: nil, permission: nil), "@model:anthropic/claude-opus-5")

    let legacy = try XCTUnwrap(WorkModelMentionDetector.mentions(in: "Run @model:anthropic/claude-opus-5?mode=cli&effort=medium&perm=auto." as NSString).first)
    XCTAssertEqual(legacy.modelId, "anthropic/claude-opus-5")
    XCTAssertEqual(legacy.effort, "medium")
    XCTAssertEqual(legacy.permission, "auto")

    let localClaudeToken = try XCTUnwrap(WorkMentionConnection.encode(target: ConnectionTarget(machineKey: "mac-1", harness: .claude), selection: .account(.claude, instanceId: "personal"), modelId: "anthropic/claude-opus-5"))
    let unresolvedLocalMention = try XCTUnwrap(WorkModelMentionDetector.mentions(in: "@model:\(localClaudeToken)" as NSString).first)
    let emptyDir = WorkModelMentionDirectory()
    XCTAssertEqual(WorkModelPillParts(mention: unresolvedLocalMention, directory: emptyDir, currentMachineKey: "mac-1").payerLabel, "Unavailable")
    XCTAssertEqual(WorkModelPillParts(mention: unresolvedLocalMention, directory: emptyDir, currentMachineKey: "mac-other").payerLabel, "Other machine")

    let multiDir = WorkModelMentionDirectory()
    multiDir.replace([
      makeTestEntry(localClaudeToken, title: "Claude Sonnet 5.6", subtitle: "Claude Code", provider: "claude", rawModelId: "anthropic/claude-sonnet-5-6", sourceId: "claude", sourceLabel: "Claude", accountLabel: "arulsharma90@gmail.com", isDefaultPayer: true),
      makeTestEntry("pick.v1.second.end", title: "Claude Sonnet 5.6", subtitle: "Claude Code", provider: "claude", rawModelId: "anthropic/claude-sonnet-5-6", sourceId: "claude", sourceLabel: "Claude", accountLabel: "work@example.com"),
    ])
    let localMention = try XCTUnwrap(WorkModelMentionDetector.mentions(in: WorkModelMentionDetector.formatToken(modelId: localClaudeToken, effort: "high", permission: "default") as NSString).first)
    let multiPill = WorkModelPillParts(mention: localMention, directory: multiDir)
    XCTAssertEqual(multiPill.payerLabel, "arulsharma90")
    XCTAssertLessThanOrEqual(WorkComposerPillRenderer.renderModel(multiPill, font: UIFont.systemFont(ofSize: 16), traits: UITraitCollection(userInterfaceStyle: .dark)).bounds.width, 314)

    let soloAntigravity = makeTestEntry("antigravity/gemini-4-neon", title: "Gemini 4 Neon", subtitle: "Antigravity", provider: "antigravity", tiers: ["medium"], sourceId: "google", sourceLabel: "Google", accountLabel: "user@gmail.com", isDefaultPayer: true)
    XCTAssertNil(soloAntigravity.compactChipPayerLabel(masked: false, hasMultipleOptions: false))

    let browseMatch = WorkComposerTriggerMatch(kind: .at, query: "opus", range: NSRange(location: 4, length: 6), modelsOnly: true)
    XCTAssertEqual(WorkComposerPillEngine.verifiedTagReplacementRange(in: "Use @@opus" as NSString, caret: 10, explicitRange: browseMatch.range, expectedMatch: browseMatch), NSRange(location: 4, length: 6))
    XCTAssertEqual(WorkComposerPillEngine.verifiedTagReplacementRange(in: "Use @@opus" as NSString, caret: 10, explicitRange: nil, expectedMatch: nil), NSRange(location: 4, length: 6))
    XCTAssertNil(WorkComposerPillEngine.verifiedTagReplacementRange(in: "Use something else" as NSString, caret: 18, explicitRange: nil, expectedMatch: browseMatch))

    let localPlace = WorkPayerPlace(machineKey: "mac-1", fleetKey: "mac-1", name: "Mac", keptSeparate: .known(false), signedIn: true, waiting: false)
    var localClaudeOption = WorkModelOption(id: "anthropic/claude-opus-5", displayName: "Claude Opus 5", tier: .flagship, tagline: "", provider: "claude", reasoningEfforts: [AgentChatModelReasoningEffort(effort: "high", description: "")], defaultReasoningEffort: "high", isAvailable: true)
    localClaudeOption.payer = WorkPayerOption(harness: .claude, kind: .account, selection: .account(.claude, instanceId: "personal"), sourceLabel: "Claude", label: "personal", isDefaultAccount: true)
    XCTAssertNil(WorkModelMentionDirectory.tagPick(option: localClaudeOption, effort: "high", runtimeProvider: "claude", place: localPlace, crossMachine: nil, supportsConnections: false))

    let controller = WorkComposerSuggestionController()
    controller.onBrowseModels = { _ in }
    controller.update(match: WorkComposerTriggerMatch(kind: .at, query: "", range: NSRange(location: 0, length: 1)))
    XCTAssertTrue(controller.isVisible)
    controller.update(match: WorkComposerTriggerMatch(kind: .at, query: "sam about the release", range: NSRange(location: 5, length: 22)))
    XCTAssertFalse(controller.isVisible)
    controller.update(match: WorkComposerTriggerMatch(kind: .at, query: "zzz", range: NSRange(location: 0, length: 5), modelsOnly: true))
    XCTAssertTrue(controller.isVisible)
  }

  func testChatAccountNoteVisibleForAllProvidersMaskedKeysAndPendingSwitch() throws {
    XCTAssertEqual(workFormatStarredKeyTail("••••4816", masked: false), "••••••••4816")
    XCTAssertEqual(workFormatStarredKeyTail("••••4816", masked: true), "••••••••")
    XCTAssertEqual(workFormatStarredKeyTail(nil, masked: false), "••••••••")

    let copilot = try XCTUnwrap(workChatAccountNoteModel(provider: "copilot", modelId: "copilot/claude-sonnet-4.6", instanceId: nil, presetId: nil, credentialId: nil, accounts: nil))
    XCTAssertEqual(copilot.primary, "GitHub sign-in")
    XCTAssertNil(copilot.maskedKey)
    XCTAssertEqual(workChatAccountNoteModel(provider: "grok", modelId: "xai/grok-4-6", instanceId: nil, presetId: nil, credentialId: nil, accounts: nil)?.primary, "Grok Build")
    let grokKey = try XCTUnwrap(workChatAccountNoteModel(provider: "grok", modelId: "xai/grok-4-6", instanceId: nil, presetId: nil, credentialId: "default", accounts: nil))
    XCTAssertEqual(grokKey.primary, "xAI API")
    XCTAssertEqual(grokKey.maskedKey, "••••••••")

    // Keyed Claude chat routes signed-in accounts via `.providerAccount` (never `targets`) and populates `currentCancelTarget`.
    let claudeAcct = makeTestAccount(id: "work", label: "Work", email: "work@example.com", isDefault: true)
    let anthropicKey = makeEverywhereNativeKey("anthropic", revChar: "c")
    let keyedClaude = try XCTUnwrap(workChatAccountNoteModel(
      provider: "claude", modelId: "anthropic/claude-opus-5", instanceId: nil, presetId: nil, credentialId: "default",
      accounts: [claudeAcct], nativeKeys: [anthropicKey], machineKey: "mac-1", isCloud: false, keptSeparate: false, allowConnectionSwitches: true
    ))
    XCTAssertTrue(keyedClaude.targets.isEmpty)
    XCTAssertEqual(keyedClaude.connectionTargets.first?.kind, .providerAccount(harness: .claude, instanceId: "work"))
    XCTAssertEqual(keyedClaude.currentCancelTarget?.kind, .nativeKey(harness: .claude, provider: .anthropic, revision: String(repeating: "c", count: 64), isCloud: false))

    // Streamer Mode redacts custom API connection names and queued switch labels.
    let customConn = ApiConnectionItem(
      id: "11111111-1111-4111-8111-111111111111", name: "Secret Corp OpenRouter", format: "openai",
      baseUrl: "https://openrouter.ai/api/v1", whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: []),
      models: ["anthropic/claude-opus-5"], keyTail: "••••9876", revision: String(repeating: "a", count: 64), harnesses: [.claude]
    )
    let directRoute = try XCTUnwrap(ConnectionRoute(harness: .claude, id: customConn.id, revision: String(repeating: "a", count: 64), model: "anthropic/claude-opus-5"))
    let directStreamer = try XCTUnwrap(workChatAccountNoteModel(
      provider: "claude", modelId: "anthropic/claude-opus-5", instanceId: nil, presetId: directRoute.presetId, credentialId: nil,
      accounts: [claudeAcct], apiConnections: [customConn], machineKey: "mac-1", isCloud: false, keptSeparate: false, allowConnectionSwitches: true, streamerMode: true
    ))
    XCTAssertEqual(directStreamer.primary, "Custom API")
    XCTAssertEqual(directStreamer.maskedKey, "••••••••")
    XCTAssertNotNil(directStreamer.currentCancelTarget)
    XCTAssertEqual(workFormatPendingAccountSwitchLabel(AgentChatPendingAccountSwitch(targetId: "api:1", label: "Secret Corp OpenRouter", maskedTail: "••••9876"), streamerMode: true), "API key · ••••••••")
    XCTAssertEqual(workFormatPendingAccountSwitchLabel(AgentChatPendingAccountSwitch(targetId: "account:work", label: "Work Personal", maskedTail: nil), streamerMode: true), "Queued switch")

    // Cross-machine availability maps synced `xai` native keys to `grok`.
    let macWithXai = try decodeTestMachine(#"{"machineKey":"mac-grok","name":"Studio","online":true,"sleepState":"awake","keptSeparate":false,"lastSeenAt":1000}"#)
    let xaiSnapshot = WorkCrossMachineModelAvailability.Snapshot(currentMachineKey: "mac-local", currentIsCloud: false, machines: [macWithXai], apiConnections: [], nativeKeys: [makeEverywhereNativeKey("xai", revChar: "d")], cloudSignIns: nil)
    XCTAssertEqual(xaiSnapshot.machines(forHarness: "grok", modelId: "xai/grok-4-6").map(\.machineKey), ["mac-grok", IntegrationWhereScope.cloudKey])

    // Antigravity Google email + Streamer Mode + `keptSeparate` Gemini API key scope.
    let statusPayload: [String: Any] = ["providerConnections": ["antigravity": ["accountEmail": "arulsharma90@gmail.com"]]]
    let agyEmail = workProviderConnectionAccountEmail(from: statusPayload, provider: "antigravity")
    XCTAssertEqual(agyEmail, "arulsharma90@gmail.com")
    XCTAssertEqual(workChatAccountNoteModel(provider: "antigravity", modelId: "antigravity/gemini-2.5-pro", instanceId: nil, presetId: nil, credentialId: nil, antigravityGoogle: true, providerAccountEmail: agyEmail, accounts: nil, streamerMode: false)?.primary, "arulsharma90@gmail.com")
    XCTAssertEqual(workChatAccountNoteModel(provider: "antigravity", modelId: "antigravity/gemini-2.5-pro", instanceId: nil, presetId: nil, credentialId: nil, antigravityGoogle: true, providerAccountEmail: agyEmail, accounts: nil, streamerMode: true)?.primary, "Google sign-in")

    let geminiKey = makeEverywhereNativeKey("antigravity-gemini", revChar: "a")
    let agyShared = try XCTUnwrap(workChatAccountNoteModel(provider: "antigravity", modelId: "antigravity/gemini-2.5-pro", instanceId: nil, presetId: nil, credentialId: nil, antigravityGoogle: true, accounts: nil, nativeKeys: [geminiKey], machineKey: "mac-1", isCloud: false, keptSeparate: false, allowConnectionSwitches: true))
    XCTAssertEqual(agyShared.connectionTargets.map(\.id), ["key:antigravity-gemini:default"])
    let agyKeptSeparate = try XCTUnwrap(workChatAccountNoteModel(provider: "antigravity", modelId: "antigravity/gemini-2.5-pro", instanceId: nil, presetId: nil, credentialId: nil, antigravityGoogle: true, accounts: nil, nativeKeys: [geminiKey], machineKey: "mac-separate", isCloud: false, keptSeparate: true, allowConnectionSwitches: true))
    XCTAssertTrue(agyKeptSeparate.connectionTargets.isEmpty)

    let claudeKey = try XCTUnwrap(workChatAccountNoteModel(provider: "claude", modelId: "anthropic/claude-opus-5", instanceId: nil, presetId: nil, credentialId: "default", accounts: nil))
    XCTAssertEqual(claudeKey.primary, "Anthropic API")
    XCTAssertEqual(claudeKey.maskedKey, "••••••••")

    // `session_meta_updated` decodes `pendingAccountSwitch` & `presetId` clears cleanly.
    let setUpdate = try JSONDecoder().decode(AgentChatSessionMetaModeUpdate.self, from: Data(#"{"pendingAccountSwitch":{"targetId":"account:work","label":"work@example.com","maskedTail":"••••4816"}}"#.utf8))
    XCTAssertEqual(setUpdate.pendingAccountSwitch?.targetId, "account:work")
    XCTAssertEqual(setUpdate.pendingAccountSwitch?.maskedTail, "••••4816")
    XCTAssertTrue(setUpdate.hasAnyField)

    let clearUpdate = try JSONDecoder().decode(AgentChatSessionMetaModeUpdate.self, from: Data(#"{"pendingAccountSwitch":null,"presetId":"connection.abc","instanceId":"work","credentialId":null}"#.utf8))
    XCTAssertTrue(clearUpdate.pendingAccountSwitchWasCleared && clearUpdate.credentialIdWasCleared)
    XCTAssertEqual(clearUpdate.presetId, "connection.abc")
    let clearPresetUpdate = try JSONDecoder().decode(AgentChatSessionMetaModeUpdate.self, from: Data(#"{"presetId":null}"#.utf8))
    XCTAssertTrue(clearPresetUpdate.presetIdWasCleared && clearPresetUpdate.hasAnyField)

    var summary = try JSONDecoder().decode(AgentChatSessionSummary.self, from: Data(#"{"sessionId":"s1","laneId":"lane-1","provider":"claude","model":"claude-opus-5","status":"running","startedAt":"2026-03-25T00:00:00.000Z","lastActivityAt":"2026-03-25T00:00:01.000Z"}"#.utf8))
    summary.applyModeUpdate(clearUpdate)
    XCTAssertEqual(summary.presetId, "connection.abc")
    var merged = summary
    summary.applyModeUpdate(clearPresetUpdate)
    merged.mergeModeFields(from: summary)
    XCTAssertNil(summary.presetId)
    XCTAssertNil(merged.presetId)

    // Queued mid-turn `confirmAppliedConnection` accepts valid `pendingAccountSwitch.targetId`
    // receipts (subscription → API key & key → Google) and rejects mismatched targetId or immediate drift.
    let keyRev = String(repeating: "a", count: 64)
    let subToKeyReq = AgentChatUpdateSessionRequest(
      sessionId: "s1", modelId: "anthropic/claude-opus-5",
      connection: ChatSessionConnection(id: "key:anthropic:default", keyVersion: keyRev), queueIfBusy: true
    )
    let queuedKeySession = try JSONDecoder().decode(AgentChatSession.self, from: Data(#"{"sessionId":"s1","laneId":"l1","provider":"claude","model":"claude-opus-5","modelId":"anthropic/claude-opus-5","instanceId":"work","status":"active","createdAt":"2026-03-25T00:00:00Z","lastActivityAt":"2026-03-25T00:00:01Z","queued":true,"pendingAccountSwitch":{"targetId":"key:anthropic:default","label":"Anthropic API"}}"#.utf8))
    XCTAssertNoThrow(try subToKeyReq.confirmAppliedConnection(in: queuedKeySession, registryVersion: nil, target: .claude))

    let wrongTargetSession = try JSONDecoder().decode(AgentChatSession.self, from: Data(#"{"sessionId":"s1","laneId":"l1","provider":"claude","model":"claude-opus-5","modelId":"anthropic/claude-opus-5","instanceId":"work","status":"active","createdAt":"2026-03-25T00:00:00Z","lastActivityAt":"2026-03-25T00:00:01Z","queued":true,"pendingAccountSwitch":{"targetId":"account:other","label":"Other"}}"#.utf8))
    XCTAssertThrowsError(try subToKeyReq.confirmAppliedConnection(in: wrongTargetSession, registryVersion: nil, target: .claude))

    let keyToGoogleReq = AgentChatUpdateSessionRequest(
      sessionId: "s2", modelId: "antigravity/gemini-2.5-pro",
      connection: ChatSessionConnection(id: "account:google", keyVersion: nil), queueIfBusy: true
    )
    let queuedGoogleSession = try JSONDecoder().decode(AgentChatSession.self, from: Data(#"{"sessionId":"s2","laneId":"l1","provider":"antigravity","model":"gemini-2.5-pro","modelId":"antigravity/gemini-2.5-pro","credentialId":"default","status":"active","createdAt":"2026-03-25T00:00:00Z","lastActivityAt":"2026-03-25T00:00:01Z","queued":true,"pendingAccountSwitch":{"targetId":"account:google","label":"Google sign-in"}}"#.utf8))
    XCTAssertNoThrow(try keyToGoogleReq.confirmAppliedConnection(in: queuedGoogleSession, registryVersion: nil, target: .antigravity))
    let immediateUnappliedSession = try JSONDecoder().decode(AgentChatSession.self, from: Data(#"{"sessionId":"s2","laneId":"l1","provider":"antigravity","model":"gemini-2.5-pro","modelId":"antigravity/gemini-2.5-pro","credentialId":"default","status":"active","createdAt":"2026-03-25T00:00:00Z","lastActivityAt":"2026-03-25T00:00:01Z","queued":false}"#.utf8))
    XCTAssertThrowsError(try keyToGoogleReq.confirmAppliedConnection(in: immediateUnappliedSession, registryVersion: nil, target: .antigravity))
  }

  func testSwitchingComputersReconcilesAccountPayerAndPayerBarCommitsValidSelection() throws {
    let placeB = WorkPayerPlace(machineKey: "mac-b", fleetKey: "mac-b", name: "Mac B", keptSeparate: .known(false), signedIn: true, waiting: false)
    let cloudPlace = WorkPayerPlace(machineKey: IntegrationWhereScope.cloudKey, fleetKey: "cloud-1", name: Brand.cloudName, keptSeparate: .known(false), signedIn: true, waiting: false)
    let acctA = WorkDraftPayer(harness: .claude, selection: .account(.claude, instanceId: "acct-a"), machineKey: "mac-a", byPerson: true, baseProvider: "claude", baseModelId: "anthropic/claude-opus-5", accountEmail: "arul@example.com")

    let matchingAccountB = makeTestAccount(id: "acct-b", label: "Work", email: "arul@example.com")
    let validOptionB = WorkPayerOption(harness: .claude, kind: .account, selection: .account(.claude, instanceId: "acct-b"), sourceLabel: "Claude", label: "arul@example.com", isDefaultAccount: false, block: nil)
    let harnessViewB = WorkPayerHarness(harness: .claude, sources: [WorkPayerSource(id: "claude", label: "Claude", kind: .account, options: [validOptionB])], defaultSelection: nil, preferred: [:])
    let rematched = workReconcileMovedDraftAccountPayer(acctA, to: placeB, targetAccounts: [matchingAccountB], targetHarnessView: harnessViewB)
    XCTAssertEqual(rematched?.machineKey, "mac-b")
    XCTAssertEqual(rematched?.selection, ConnectionSelection.account(.claude, instanceId: "acct-b"))

    let otherAccountB = makeTestAccount(id: "acct-other", label: "Other", email: "other@example.com", plan: "Pro", isDefault: true)
    XCTAssertNil(workReconcileMovedDraftAccountPayer(acctA, to: placeB, targetAccounts: [otherAccountB], targetHarnessView: harnessViewB))
    XCTAssertEqual(workReconcileMovedDraftAccountPayer(acctA, to: cloudPlace, targetAccounts: [], targetHarnessView: harnessViewB), acctA)

    let paidDefaultViewB = WorkPayerHarness(harness: .claude, sources: [WorkPayerSource(id: "claude", label: "Claude", kind: .account, options: [validOptionB])], defaultSelection: .key(.anthropic, keyVersion: String(repeating: "b", count: 64)), preferred: [:])
    XCTAssertEqual(workReconcileMovedDraftAccountPayer(acctA, to: placeB, targetAccounts: [otherAccountB], targetHarnessView: paidDefaultViewB), acctA)
    XCTAssertEqual(workReconcileMovedDraftAccountPayer(acctA, to: placeB, targetAccounts: nil, targetHarnessView: harnessViewB, targetSettled: false), acctA)

    let localKeyA = WorkDraftPayer(harness: .claude, selection: .key(.anthropic, keyVersion: String(repeating: "a", count: 64)), machineKey: "mac-a", byPerson: true, baseProvider: "claude", baseModelId: "anthropic/claude-opus-5")
    XCTAssertEqual(workReconcileMovedDraftAccountPayer(localKeyA, to: cloudPlace, targetAccounts: [], targetHarnessView: nil), localKeyA)

    var opusRow = WorkModelOption(id: "anthropic/claude-opus-5", displayName: "Claude Opus 5", tier: .flagship, tagline: "", provider: "claude", isAvailable: true)
    opusRow.payer = validOptionB
    let committed = workModelPickerRowToCommitOnPayerChange(option: validOptionB, rowsForOption: [opusRow], selectedModelId: "anthropic/claude-opus-5", selectedRuntimeProvider: "claude", pickerMode: .use, isBusy: false)
    XCTAssertEqual(committed?.id, "anthropic/claude-opus-5")
    XCTAssertEqual(committed?.payer?.selection, validOptionB.selection)

    var blockedOption = validOptionB
    blockedOption.block = WorkPayerBlock(kind: .signedOut, reason: "Signed out")
    XCTAssertNil(workModelPickerRowToCommitOnPayerChange(option: blockedOption, rowsForOption: [opusRow], selectedModelId: "anthropic/claude-opus-5", selectedRuntimeProvider: "claude", pickerMode: .use, isBusy: false))
    XCTAssertNil(workModelPickerRowToCommitOnPayerChange(option: validOptionB, rowsForOption: [opusRow], selectedModelId: "anthropic/claude-opus-5", selectedRuntimeProvider: "opencode", pickerMode: .use, isBusy: false))
    XCTAssertNil(workModelPickerRowToCommitOnPayerChange(option: validOptionB, rowsForOption: [opusRow], selectedModelId: "anthropic/claude-opus-5", selectedRuntimeProvider: "claude", isDirectActive: true, pickerMode: .use, isBusy: false))
    XCTAssertNil(workModelPickerRowToCommitOnPayerChange(option: validOptionB, rowsForOption: [opusRow], selectedModelId: "openai/gpt-5.2", selectedRuntimeProvider: "codex", pickerMode: .use, isBusy: false))
    XCTAssertNil(workModelPickerRowToCommitOnPayerChange(option: validOptionB, rowsForOption: [opusRow], selectedModelId: "anthropic/claude-opus-5", selectedRuntimeProvider: "claude", pickerMode: .tag, isBusy: false))
  }

  /// Grok Build key switching uses `connection: { id: "key:xai:default", keyVersion }`
  /// (never Claude/Codex `cloudApiKey`), pins `keyVersion` on launch/switch/retry,
  /// and disables automatic xAI billing on explicit Cloud subscription chats.
  func testGrokBuildCloudKeyRoutesAndConnectionSwitchingPinKeyVersion() throws {
    func signIns(_ rows: String, unknown: Bool = false) throws -> CloudAccountSignIns {
      try JSONDecoder().decode(CloudAccountSignIns.self, from: Data(#"{"signIns":[\#(rows)],"unknown":\#(unknown)}"#.utf8))
    }
    let v1 = String(repeating: "a", count: 32)
    let v2 = String(repeating: "b", count: 32)
    let grokManual = #"{"id":"grok","providers":["grok"],"saved":true,"keyVersion":"\#(v1)","useForCloudChats":false,"eligibleForAutomaticUse":false,"eligibleForExplicitUse":true}"#
    let grokAuto = #"{"id":"grok","providers":["grok"],"saved":true,"keyVersion":"\#(v1)","useForCloudChats":true,"eligibleForAutomaticUse":true,"eligibleForExplicitUse":true}"#
    let grokRejected = #"{"id":"grok","providers":["grok"],"saved":true,"keyVersion":"\#(v1)","rejectedAt":"2026-12-29T04:00:00Z","eligibleForAutomaticUse":false,"eligibleForExplicitUse":false}"#

    // 1. CloudAccountSignIns resolves Grok Build key state & version.
    XCTAssertEqual(try signIns(grokAuto).launchKeyState("grok"), .automatic)
    XCTAssertEqual(try signIns(grokAuto).launchKeyVersion("grok")?.value, v1)
    XCTAssertEqual(try signIns(grokManual).launchKeyState("grok"), .explicit)
    XCTAssertEqual(try signIns(grokManual).launchKeyVersion("grok")?.value, v1)
    XCTAssertEqual(try signIns(grokRejected).launchKeyState("grok"), .rejected)
    XCTAssertNil(try signIns(grokRejected).launchKeyVersion("grok"))
    XCTAssertNil(try signIns(grokAuto, unknown: true).launchKeyVersion("grok"))

    // 2. WorkCloudChatRoute treats Grok Build like Antigravity: plain Chat stays
    // subscription-ready, catalog "default" never grants consent, picked key is verified.
    XCTAssertNil(WorkCloudChatRoute.credential(
      onCloud: true, provider: "grok", cli: false, modelCredential: "default", choseKey: false, choseGoogle: false
    ))
    XCTAssertNil(WorkCloudChatRoute.credential(
      onCloud: true, provider: "grok", cli: false, modelCredential: "default", choseKey: false, choseGoogle: true
    ))
    XCTAssertEqual(WorkCloudChatRoute.credential(
      onCloud: true, provider: "grok", cli: false, modelCredential: nil, choseKey: true, choseGoogle: false
    ), "default")
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "grok", credentialId: nil, keyState: .absent), .ready)
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "grok", credentialId: nil, keyState: .rejected), .ready)
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "grok", credentialId: "default", keyState: .explicit), .ready)
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "grok", credentialId: "default", keyState: .rejected), .rejected)
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "grok", credentialId: "default", keyState: .absent), .missing)

    // 3. WorkPayerModel pins cloudKeyVersion without forcing explicit credentialId
    // for automatic Cloud xAI keys, and sets disableAutomaticApiKey for explicit subscription.
    let payers = WorkPayerModel()
    XCTAssertEqual(payers.credentialId(
      provider: "grok", modelId: "xai/grok-4-6", cli: false, onCloud: true, modelCredential: nil, keyState: .automatic
    ), "default")
    XCTAssertNil(payers.credentialId(
      provider: "grok", modelId: "xai/grok-4-6", cli: false, onCloud: true, modelCredential: nil, keyState: .explicit
    ))
    let autoFields = payers.fields(
      provider: "grok", modelId: "xai/grok-4-6", presetId: nil, credentialId: "default",
      cloudKeyVersion: CloudKeyVersion(v1), disableAutomaticApiKey: false
    )
    XCTAssertNil(autoFields.credentialId)
    XCTAssertEqual(autoFields.cloudKeyVersion?.value, v1)
    XCTAssertFalse(autoFields.disableAutomaticApiKey)

    // 4. NewChatConnectionLaunch admission for Grok Build (automatic key, explicit key,
    // explicit subscription requiring disableAutomaticApiKey, and Cloud CLI).
    let autoSignIns = try signIns(grokAuto)
    let manualSignIns = try signIns(grokManual)
    func launchIssue(
      machineKey: String = IntegrationWhereScope.cloudKey, cli: Bool = false,
      credentialId: String? = nil, cloudKeyVersion: String? = nil,
      disableAutomaticApiKey: Bool = false, signIns: CloudAccountSignIns? = autoSignIns
    ) -> String? {
      NewChatConnectionLaunch(
        provider: "grok", modelId: "xai/grok-4-6", cli: cli, presetId: nil, instanceId: nil,
        credentialId: credentialId, cloudKeyVersion: cloudKeyVersion,
        disableAutomaticApiKey: disableAutomaticApiKey, choice: nil
      ).issue(
        machineKey: machineKey, keptSeparate: false, connections: [],
        preferences: ConnectionPreferences(), loaded: true, cloudSignIns: signIns, signedIn: true
      )
    }
    XCTAssertNil(launchIssue(credentialId: nil, cloudKeyVersion: v1, disableAutomaticApiKey: false, signIns: autoSignIns))
    XCTAssertNotNil(launchIssue(credentialId: nil, cloudKeyVersion: v2, disableAutomaticApiKey: false, signIns: autoSignIns))
    XCTAssertNotNil(launchIssue(credentialId: nil, cloudKeyVersion: v1, disableAutomaticApiKey: false, signIns: manualSignIns))
    XCTAssertNil(launchIssue(credentialId: "default", cloudKeyVersion: v1, disableAutomaticApiKey: false, signIns: manualSignIns))
    XCTAssertNotNil(launchIssue(credentialId: "default", cloudKeyVersion: v2, disableAutomaticApiKey: false, signIns: manualSignIns))
    XCTAssertNil(launchIssue(credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: true, signIns: autoSignIns))
    XCTAssertNotNil(launchIssue(credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: false, signIns: autoSignIns))
    XCTAssertNil(launchIssue(cli: true, credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: true, signIns: autoSignIns))
    XCTAssertNotNil(launchIssue(cli: true, credentialId: "default", cloudKeyVersion: v1, disableAutomaticApiKey: false, signIns: autoSignIns))
    XCTAssertNil(launchIssue(machineKey: "machine:studio", credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: false, signIns: nil))
    XCTAssertNotNil(launchIssue(machineKey: "machine:studio", credentialId: "default", cloudKeyVersion: v1, disableAutomaticApiKey: false, signIns: nil))

    // 5. Existing-chat Grok key switching uses connection `key:xai:default` + keyVersion,
    // NEVER Claude/Codex `cloudApiKey`.
    let xaiSwitch = AgentChatUpdateSessionRequest(
      sessionId: "chat-grok-1",
      modelId: "xai/grok-4-6",
      presetId: .some(nil),
      connection: ChatSessionConnection(id: "key:xai:default", keyVersion: v1)
    )
    XCTAssertNoThrow(try xaiSwitch.validateConnection(isCloud: false, target: nil, currentCloudVersion: nil))
    XCTAssertNoThrow(try xaiSwitch.validateConnection(isCloud: true, target: nil, currentCloudVersion: CloudKeyVersion(v1)))
    XCTAssertThrowsError(try xaiSwitch.validateConnection(isCloud: true, target: nil, currentCloudVersion: CloudKeyVersion(v2)))
    XCTAssertThrowsError(try xaiSwitch.validateConnection(isCloud: true, target: nil, currentCloudVersion: nil))

    let unversionedXai = AgentChatUpdateSessionRequest(
      sessionId: "chat-grok-1", modelId: "xai/grok-4-6", presetId: .some(nil),
      connection: ChatSessionConnection(id: "key:xai:default", keyVersion: nil)
    )
    XCTAssertThrowsError(try unversionedXai.validateConnection(isCloud: false, target: nil, currentCloudVersion: nil))

    let forbiddenCloudApiKey = AgentChatUpdateSessionRequest(
      sessionId: "chat-grok-1", modelId: "xai/grok-4-6", presetId: .some(nil),
      cloudApiKey: "grok", cloudKeyVersion: v1
    )
    XCTAssertThrowsError(try forbiddenCloudApiKey.validateConnection(isCloud: true, target: nil, currentCloudVersion: CloudKeyVersion(v1)))

    func session(provider: String, credentialId: String?, keyVersion: String?) throws -> AgentChatSession {
      let cred = credentialId.map { #""\#($0)""# } ?? "null"
      let rev = keyVersion.map { #""\#($0)""# } ?? "null"
      let json = """
      {"sessionId":"chat-grok-1","laneId":"lane-1","provider":"\(provider)","model":"grok-4.6","modelId":"xai/grok-4-6",
       "credentialId":\(cred),"connectionKeyVersion":\(rev),"status":"idle","createdAt":"2026-12-29T00:00:00Z"}
      """
      return try JSONDecoder().decode(AgentChatSession.self, from: Data(json.utf8))
    }
    XCTAssertNoThrow(try xaiSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: "default", keyVersion: v1), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try xaiSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: "default", keyVersion: v2), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try xaiSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: "default", keyVersion: nil), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try xaiSwitch.confirmAppliedConnection(
      in: try session(provider: "codex", credentialId: "default", keyVersion: v1), registryVersion: nil, target: nil
    ))

    // 6. Existing-chat Grok account switch back (`account:grok`, keyVersion: nil)
    // validates both local & Cloud and requires credentialId/connectionKeyVersion cleared.
    let accountSwitch = AgentChatUpdateSessionRequest(
      sessionId: "chat-grok-1",
      modelId: "xai/grok-4-6",
      presetId: .some(nil),
      connection: ChatSessionConnection(id: "account:grok", keyVersion: nil)
    )
    XCTAssertNoThrow(try accountSwitch.validateConnection(isCloud: false, target: nil, currentCloudVersion: nil))
    XCTAssertNoThrow(try accountSwitch.validateConnection(isCloud: true, target: nil, currentCloudVersion: CloudKeyVersion(v1)))
    XCTAssertNoThrow(try accountSwitch.validateConnection(isCloud: true, target: nil, currentCloudVersion: nil))

    let versionedAccount = AgentChatUpdateSessionRequest(
      sessionId: "chat-grok-1", modelId: "xai/grok-4-6", presetId: .some(nil),
      connection: ChatSessionConnection(id: "account:grok", keyVersion: v1)
    )
    XCTAssertThrowsError(try versionedAccount.validateConnection(isCloud: false, target: nil, currentCloudVersion: nil))
    XCTAssertThrowsError(try versionedAccount.validateConnection(isCloud: true, target: nil, currentCloudVersion: CloudKeyVersion(v1)))

    XCTAssertNoThrow(try accountSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: nil, keyVersion: nil), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try accountSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: "default", keyVersion: v1), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try accountSwitch.confirmAppliedConnection(
      in: try session(provider: "grok", credentialId: nil, keyVersion: v1), registryVersion: nil, target: nil
    ))
    XCTAssertThrowsError(try accountSwitch.confirmAppliedConnection(
      in: try session(provider: "claude", credentialId: nil, keyVersion: nil), registryVersion: nil, target: nil
    ))
  }

  /// Cloud Grok drafts freeze the reviewed xAI key version (explicit and automatic)
  /// and fail closed if the key rotates, is rejected/removed, or toggles off before Send.
  func testGrokCloudDraftPayerFreezesVersionAndDetectsStaleState() throws {
    let rawV1 = String(repeating: "a", count: 32)
    let rawV2 = String(repeating: "b", count: 32)
    let v1 = try XCTUnwrap(CloudKeyVersion(rawV1))
    let v2 = try XCTUnwrap(CloudKeyVersion(rawV2))
    let rotatedSignIns = try JSONDecoder().decode(CloudAccountSignIns.self, from: Data("""
      {"signIns":[{"id":"grok","providers":["grok"],"saved":true,"keyVersion":"\(rawV2)","useForCloudChats":true,"eligibleForAutomaticUse":true,"eligibleForExplicitUse":true}],"unknown":false}
      """.utf8))

    // Explicit xAI key pick pins v1 and never re-reads live v2.
    let explicit = WorkGrokCloudDraftPayer.explicitKey(v1)
    XCTAssertEqual(WorkGrokCloudDraftPayer.credentialId(selected: explicit, liveState: .explicit), "default")
    XCTAssertEqual(WorkGrokCloudDraftPayer.pinnedCloudKeyVersion(selected: explicit, liveState: .explicit, liveVersion: v2), v1)
    let explicitFields = WorkGrokCloudDraftPayer.fields(selected: explicit, liveState: .explicit, liveVersion: v2)
    XCTAssertEqual(explicitFields.credentialId, "default")
    XCTAssertEqual(explicitFields.cloudKeyVersion, v1)
    XCTAssertFalse(explicitFields.disableAutomaticApiKey)
    XCTAssertNil(WorkGrokCloudDraftPayer.staleProblem(selected: explicit, liveState: .explicit, liveVersion: v1))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: explicit, liveState: .explicit, liveVersion: v2))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: explicit, liveState: .rejected, liveVersion: v1))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: explicit, liveState: .absent, liveVersion: nil))

    // Even if Send runs against rotated live sign-ins, the frozen v1 fails closed in NewChatConnectionLaunch.
    let rotatedLaunch = NewChatConnectionLaunch(
      provider: "grok", modelId: "xai/grok-4-6", cli: false, presetId: nil, instanceId: nil,
      credentialId: explicitFields.credentialId, cloudKeyVersion: explicitFields.cloudKeyVersion?.value,
      disableAutomaticApiKey: explicitFields.disableAutomaticApiKey, choice: nil
    )
    XCTAssertNotNil(rotatedLaunch.issue(
      machineKey: IntegrationWhereScope.cloudKey, keptSeparate: false, connections: [],
      preferences: ConnectionPreferences(), loaded: true, cloudSignIns: rotatedSignIns, signedIn: true
    ))

    // Automatic xAI key freezes v1; rotation or disabling useForCloudChats blocks before Send.
    let auto = WorkGrokCloudDraftPayer.automaticKey(v1)
    let autoFields = WorkGrokCloudDraftPayer.fields(selected: auto, liveState: .automatic, liveVersion: v2)
    XCTAssertNil(autoFields.credentialId)
    XCTAssertEqual(autoFields.cloudKeyVersion, v1)
    XCTAssertFalse(autoFields.disableAutomaticApiKey)
    XCTAssertNil(WorkGrokCloudDraftPayer.staleProblem(selected: auto, liveState: .automatic, liveVersion: v1))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: auto, liveState: .automatic, liveVersion: v2))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: auto, liveState: .explicit, liveVersion: v1))
    XCTAssertNotNil(WorkGrokCloudDraftPayer.staleProblem(selected: auto, liveState: .rejected, liveVersion: v1))

    // Explicit Grok Build sign-in stays on disableAutomaticApiKey even if useForCloudChats turns on.
    let accountFields = WorkGrokCloudDraftPayer.fields(selected: .account, liveState: .automatic, liveVersion: v2)
    XCTAssertNil(accountFields.credentialId)
    XCTAssertNil(accountFields.cloudKeyVersion)
    XCTAssertTrue(accountFields.disableAutomaticApiKey)
    XCTAssertNil(WorkGrokCloudDraftPayer.staleProblem(selected: .account, liveState: .automatic, liveVersion: v2))

    // Project-scoped consent reset key (Finding #4): switching projects on DAEX Cloud
    // changes the scope key so explicit one-chat xAI key consent resets in New Chat and Hub.
    let projectA = WorkGrokCloudDraftPayer.consentScopeKey(
      provider: "grok", machineKey: IntegrationWhereScope.cloudKey, isCloud: true, isCli: false, projectId: "proj-a"
    )
    let projectB = WorkGrokCloudDraftPayer.consentScopeKey(
      provider: "grok", machineKey: IntegrationWhereScope.cloudKey, isCloud: true, isCli: false, projectId: "proj-b"
    )
    let projectACli = WorkGrokCloudDraftPayer.consentScopeKey(
      provider: "grok", machineKey: IntegrationWhereScope.cloudKey, isCloud: true, isCli: true, projectId: "proj-a"
    )
    let projectALocal = WorkGrokCloudDraftPayer.consentScopeKey(
      provider: "grok", machineKey: "machine:studio", isCloud: false, isCli: false, projectId: "proj-a"
    )
    XCTAssertNotEqual(projectA, projectB)
    XCTAssertNotEqual(projectA, projectACli)
    XCTAssertNotEqual(projectA, projectALocal)
  }

  /// Open-chat Grok Build billing switches validate pinned xAI key versions, fail closed
  /// on rotation/rejection/offline hosts (no silent wake), and allow switching back to `account:grok`.
  @MainActor
  func testOpenChatGrokBillingSwitchValidationAndRecoveryCopy() {
    let v1 = String(repeating: "a", count: 32)
    let v2 = String(repeating: "b", count: 32)
    let onAccount = WorkOpenChatPayer(
      provider: "grok", modelId: "xai/grok-4.7", presetId: nil, selection: nil,
      grokCredentialId: nil, grokKeyVersion: nil
    )
    let onKeyV1 = WorkOpenChatPayer(
      provider: "grok", modelId: "xai/grok-4.7", presetId: nil, selection: nil,
      grokCredentialId: "default", grokKeyVersion: v1
    )
    let availableV1 = WorkGrokBillingState(activeKey: false, keyStatus: .available(keyVersion: v1, tail: "…9f2a"), isCloud: false)
    let availableV2 = WorkGrokBillingState(activeKey: false, keyStatus: .available(keyVersion: v2, tail: "…7c4e"), isCloud: true)
    let rejectedState = WorkGrokBillingState(activeKey: true, keyStatus: .rejected, isCloud: true)

    let keyConnV1 = ChatSessionConnection(id: "key:xai:default", keyVersion: v1)
    let accountConn = ChatSessionConnection(id: "account:grok", keyVersion: nil)

    // Account -> xAI API key (pinned v1) on live host applies.
    XCTAssertEqual(
      WorkPayerModel.validateGrokBillingSwitch(
        connection: keyConnV1, modelId: "xai/grok-4.7", openChat: onAccount, state: availableV1, isLiveHost: true
      ),
      .apply(.grokConnection(keyConnV1))
    )

    // Sleeping / offline host fails closed without waking.
    if case .rejected = WorkPayerModel.validateGrokBillingSwitch(
      connection: keyConnV1, modelId: "xai/grok-4.7", openChat: onAccount, state: availableV1, isLiveHost: false
    ) {} else {
      XCTFail("Expected offline/sleeping host to reject billing switch without wake")
    }

    // Rotated key (v1 pinned vs v2 live) fails closed.
    if case .rejected = WorkPayerModel.validateGrokBillingSwitch(
      connection: keyConnV1, modelId: "xai/grok-4.7", openChat: onAccount, state: availableV2, isLiveHost: true
    ) {} else {
      XCTFail("Expected rotated xAI key version to fail closed")
    }

    // Same model + same pinned key version is a no-op (no spurious updateSession).
    XCTAssertEqual(
      WorkPayerModel.validateGrokBillingSwitch(
        connection: keyConnV1, modelId: "xai/grok-4.7", openChat: onKeyV1, state: availableV1, isLiveHost: true
      ),
      .unchanged
    )

    // Rejected Cloud key -> `account:grok` succeeds on live host so user can switch back to Grok Build sign-in.
    XCTAssertEqual(
      WorkPayerModel.validateGrokBillingSwitch(
        connection: accountConn, modelId: "xai/grok-4.7", openChat: onKeyV1, state: rejectedState, isLiveHost: true
      ),
      .apply(.grokConnection(accountConn))
    )

    // Same model already on `account:grok` is a no-op.
    XCTAssertEqual(
      WorkPayerModel.validateGrokBillingSwitch(
        connection: accountConn, modelId: "xai/grok-4.7", openChat: onAccount, state: availableV1, isLiveHost: true
      ),
      .unchanged
    )

    // Staged Grok billing invalidates rotated/rejected/removed xAI keys immediately
    // without silently falling back to Grok Build sign-in.
    XCTAssertEqual(availableV1.resolveStaged(keyConnV1), .key(keyConnV1))
    XCTAssertEqual(availableV1.resolveStaged(accountConn), .account(accountConn))
    XCTAssertEqual(availableV1.resolveStaged(nil), .none)
    if case .staleKey = availableV2.resolveStaged(keyConnV1) {} else {
      XCTFail("Expected rotated live xAI key to invalidate staged key selection without falling back to account")
    }
    if case .staleKey = rejectedState.resolveStaged(keyConnV1) {} else {
      XCTFail("Expected rejected live xAI key to invalidate staged key selection without falling back to account")
    }
    let unavailableState = WorkGrokBillingState(activeKey: false, keyStatus: .unavailable, isCloud: false)
    if case .staleKey = unavailableState.resolveStaged(keyConnV1) {} else {
      XCTFail("Expected removed live xAI key to invalidate staged key selection without falling back to account")
    }

    // Cloud billing hold message for Grok xAI key names Grok Build sign-in recovery.
    let rejectedHold = WorkCloudBillingHold(
      sessionId: "chat-1", provider: "grok", failureId: "err-1", reason: .rejectedKey, onKey: true
    )
    let missingHold = WorkCloudBillingHold(
      sessionId: "chat-1", provider: "grok", failureId: "err-2", reason: .missingKey, onKey: true
    )
    XCTAssertTrue(rejectedHold.message.contains("Grok Build sign-in"))
    XCTAssertTrue(missingHold.message.contains("Grok Build sign-in"))
  }

  /// Recovery picker retry allows re-applying a failed effort after onSelectModel moved a bare Grok chat,
  /// while rejecting unrelated model/provider/payer changes.
  func testBareModelRecoveryPickRetryContract() {
    let before = WorkOpenChatPayer(provider: "grok", modelId: "xai/grok-5-beta", presetId: nil, selection: nil)
    let afterModel = WorkOpenChatPayer(provider: "grok", modelId: "xai/grok-4.7", presetId: nil, selection: nil)
    let driftedOther = WorkOpenChatPayer(provider: "grok", modelId: "xai/grok-4-6", presetId: nil, selection: nil)
    let driftedClaude = WorkOpenChatPayer(provider: "claude", modelId: "claude-sonnet-4-6", presetId: nil, selection: nil)

    XCTAssertTrue(workCanRetryBareModelPick(
      pickedChat: before, currentChat: before, pickedChange: .model, freshChange: .model,
      targetModelId: "xai/grok-4.7", targetProvider: "grok"
    ))
    XCTAssertTrue(workCanRetryBareModelPick(
      pickedChat: before, currentChat: afterModel, pickedChange: .model, freshChange: .model,
      targetModelId: "xai/grok-4.7", targetProvider: "grok"
    ))
    XCTAssertFalse(workCanRetryBareModelPick(
      pickedChat: before, currentChat: driftedOther, pickedChange: .model, freshChange: .model,
      targetModelId: "xai/grok-4.7", targetProvider: "grok"
    ))
    XCTAssertFalse(workCanRetryBareModelPick(
      pickedChat: before, currentChat: driftedClaude, pickedChange: .model, freshChange: .model,
      targetModelId: "xai/grok-4.7", targetProvider: "grok"
    ))
  }

  /// Archived Cursor chats are read-only (cannot become Leads) and Continue in Grok Build
  /// prefers the default Grok Build model before falling back to the first available xai/ model.
  func testRetiredCursorReadOnlyAndGrokTargetContract() {
    XCTAssertTrue(workIsRetiredCursorChat(provider: "cursor", toolType: nil))
    XCTAssertTrue(workIsRetiredCursorChat(provider: nil, toolType: "cursor"))
    XCTAssertTrue(workIsRetiredCursorChat(provider: " Cursor ", toolType: nil))
    XCTAssertFalse(workIsRetiredCursorChat(provider: "grok", toolType: "grok-chat"))
    XCTAssertFalse(workCanBeLead(toolType: "cursor"))
    XCTAssertFalse(workCanBeLead(toolType: "t3-chat"))
    XCTAssertTrue(workCanBeLead(toolType: "grok-chat"))

    XCTAssertEqual(
      workRetiredCursorGrokTargetModelId(from: ["claude-sonnet-4-6", "xai/grok-4.7", "xai/grok-4-6"]),
      "xai/grok-4-6"
    )
    XCTAssertEqual(
      workRetiredCursorGrokTargetModelId(from: ["claude-sonnet-4-6", "xai/grok-4.7"]),
      "xai/grok-4.7"
    )
    XCTAssertNil(workRetiredCursorGrokTargetModelId(from: ["claude-sonnet-4-6", "openai/gpt-5.4"]))

    // Failed or unavailable catalog read must not be misreported as missing Grok Build login.
    let readError = NSError(domain: "ADE", code: 24, userInfo: [NSLocalizedDescriptionKey: "Disconnected"])
    XCTAssertEqual(
      WorkRetiredCursorGrokTargetResolution.resolve(.failure(readError)),
      .catalogUnavailable
    )
    XCTAssertEqual(
      WorkRetiredCursorGrokTargetResolution.resolve(.success(nil)),
      .catalogUnavailable
    )
    XCTAssertEqual(
      WorkRetiredCursorGrokTargetResolution.resolve(.success(["claude-sonnet-4-6"])),
      .connectRequired
    )
    XCTAssertEqual(
      WorkRetiredCursorGrokTargetResolution.resolve(.success(["claude-sonnet-4-6", "xai/grok-4.7", "xai/grok-4-6"])),
      .target("xai/grok-4-6")
    )
  }

  /// AccountProviderApiKeySheet target place matches the answering host (Cloud vs personal computer).
  func testGrokBuildAccountKeySheetPlaceMatchesTarget() {
    let sync = SyncService()
    let fleet = MachineFleet()
    let cloudComputer = SettingsProviderComputer(
      id: SettingsProvidersPage.cloudScopeId, name: Brand.cloudName, symbol: ADECloudMachine.symbol, kind: .cloud
    )
    let studioComputer = SettingsProviderComputer(
      id: "machine:studio", name: "Mac Studio", symbol: "macstudio", kind: .projectLink, fleetKey: "machine:studio", colorKey: "acct-studio"
    )
    let cloudOnly = settingsAccountKeyHostAndPlace(
      [cloudComputer], syncService: sync, fleet: fleet, projectLink: nil, cloudOffered: true, fallbackName: "Mac Studio"
    )
    XCTAssertTrue(cloudOnly.place.isCloud)
    XCTAssertEqual(cloudOnly.place.scopeKey, IntegrationWhereScope.cloudKey)
    XCTAssertEqual(cloudOnly.place.name, Brand.cloudName)

    let personal = settingsAccountKeyHostAndPlace(
      [studioComputer, cloudComputer], syncService: sync, fleet: fleet, projectLink: studioComputer, cloudOffered: true, fallbackName: "Mac Studio"
    )
    XCTAssertFalse(personal.place.isCloud)
    XCTAssertEqual(personal.place.scopeKey, "acct-studio")
    XCTAssertEqual(personal.place.name, "Mac Studio")
  }
}
