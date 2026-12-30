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
}
