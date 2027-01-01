import XCTest
@testable import ADE

@MainActor
final class CloudProviderAccessTests: XCTestCase {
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
