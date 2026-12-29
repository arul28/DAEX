import XCTest
@testable import ADE

/// Account API contracts through the phone's public client. In particular, silent proof
/// requests must name the right targets, and older server responses must remain usable.
final class CloudAccountRequestTests: XCTestCase {
  func testConnectionSaveAndDeletePreserveTheComputerScopeAndRevision() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [CloudAccountStubProtocol.self]
    let client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "account",
                                   session: URLSession(configuration: config))
    defer { CloudAccountStubProtocol.reset() }
    let draft = ApiConnectionDraft(id: "e1dd4b91-8008-4c13-8da6-e26d290bb427", name: "Test", format: "chat", baseUrl: "https://gateway.example.com/v1",
      whereScope: .init(whereMode: .only, machines: ["mac"]), key: "fixture-secret", headers: [])
    CloudAccountStubProtocol.answer = Data("""
      {"connection":{"id":"e1dd4b91-8008-4c13-8da6-e26d290bb427","name":"Test","format":"chat",
       "baseUrl":"https://gateway.example.com/v1","where":{"mode":"only","machines":["mac"]},
       "models":["org/example"],"modelNicknames":{"org/example":"Fast one"},"keyTail":"cret","headerNames":[],"revision":"2026-12-28T08:00:00.000Z"}}
      """.utf8)
    let saved = try await client.saveApiConnection(draft: draft, models: ["org/example", "org/blank"],
      modelNicknames: ["org/example": "  Fast one ", "org/blank": " ", "org/removed": "Old"], testedModel: nil, revision: "absent")
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.absoluteString, "https://account.test/cloud/api-connections")
    XCTAssertEqual(CloudAccountStubProtocol.bearers, ["Bearer account"])
    let body = try JSONSerialization.jsonObject(with: XCTUnwrap(CloudAccountStubProtocol.body)) as? [String: Any]
    let sent = try XCTUnwrap(body?["draft"] as? [String: Any])
    XCTAssertEqual(sent["id"] as? String, saved.id)
    XCTAssertEqual(body?["revision"] as? String, "absent")
    XCTAssertEqual(body?["modelNicknames"] as? [String: String], ["org/example": "Fast one"])
    XCTAssertEqual(saved.modelNicknames, ["org/example": "Fast one"])
    XCTAssertEqual(sent["where"] as? NSDictionary, ["mode": "only", "machines": ["mac"]] as NSDictionary)
    XCTAssertEqual(sent["key"] as? String, draft.key)
    XCTAssertFalse(saved.whereScope.allowsCloud)
    CloudAccountStubProtocol.answer = Data(#"{"ok":true}"#.utf8)
    try await client.deleteApiConnection(id: saved.id, revision: saved.revision)
    XCTAssertEqual(CloudAccountStubProtocol.deleteRequest?.value(forHTTPHeaderField: "If-Match"), saved.revision)
  }

  private struct Case {
    let name: String
    let path: String
    let answer: String
    let call: (CloudServerClient) async throws -> Void
    /// The keys the server reads, as JSON values (`NSNull` is an explicit null).
    let expected: [String: Any]
    /// Keys that must not be sent at all (an absent optional, not a null).
    let absent: [String]
  }

  private static let turn = CloudSponsoredTurn(
    turnId: "turn-1",
    finishedAt: nil,
    messages: [CloudSponsoredMessage(role: "user", content: "fix the build"), CloudSponsoredMessage(role: "assistant", content: "done")]
  )
  private static let device = CloudSponsoredDevice(type: "mobile", os: "ios", osVersion: "27.0", ua: "DAEX-iOS/1", tracking: nil)

  func testAccountCallBodiesMatchTheServerContract() async throws {
    let cases: [Case] = [
      Case(
        name: "a successful HTTP response can still refuse a Free Models viewer",
        path: "/cloud/free-models/seen",
        answer: #"{"ok":false}"#,
        call: {
          let accepted = try await $0.freeModelsSeen(chatId: "chat-1", device: Self.device)
          XCTAssertFalse(accepted)
        },
        expected: ["chatId": "chat-1"],
        absent: ["messages"]
      ),
      Case(
        name: "an accepted Free Models viewer can be remembered",
        path: "/cloud/free-models/seen",
        answer: #"{"ok":true}"#,
        call: {
          let accepted = try await $0.freeModelsSeen(chatId: "chat-1", device: Self.device)
          XCTAssertTrue(accepted)
        },
        expected: ["chatId": "chat-1"],
        absent: ["messages"]
      ),
      Case(
        name: "sent: a chat on a cloud computer",
        path: "/cloud/sponsored/sent",
        answer: #"{"counted":true}"#,
        call: { try await $0.sponsoredSent(instanceId: "inst-1", phoneId: nil, chatId: "chat-1", messageId: "msg-1") },
        expected: ["instanceId": "inst-1", "chatId": "chat-1", "messageId": "msg-1"],
        absent: ["phoneId"]
      ),
      Case(
        name: "sent: a chat on the person's own computer holding the cloud iPhone",
        path: "/cloud/sponsored/sent",
        answer: #"{"counted":true}"#,
        call: { try await $0.sponsoredSent(instanceId: nil, phoneId: "phone-1", chatId: "chat-2", messageId: "msg-2") },
        expected: ["instanceId": NSNull(), "phoneId": "phone-1", "chatId": "chat-2", "messageId": "msg-2"],
        absent: []
      ),
      Case(
        name: "ad: a chat holding the cloud iPhone",
        path: "/cloud/sponsored/ad",
        answer: #"{"ad":null,"reason":"no_fill"}"#,
        call: { _ = try await $0.sponsoredAd(instanceId: nil, phoneId: "phone-1", chatId: "chat-2", turn: Self.turn, device: Self.device, format: .belowReply) },
        expected: [
          "instanceId": NSNull(), "phoneId": "phone-1", "chatId": "chat-2", "turnId": "turn-1", "format": "below_reply",
          "messages": [["role": "user", "content": "fix the build"], ["role": "assistant", "content": "done"]],
        ],
        absent: ["displayNow"]
      ),
      Case(
        name: "ad: a visible dock claims the card at send", path: "/cloud/sponsored/ad",
        answer: #"{"ad":null,"reason":"no_fill"}"#,
        call: {
          _ = try await $0.sponsoredAd(
            instanceId: nil, chatId: "chat-3", turnId: "turn-1", phase: "send", displayNow: true,
            messages: [Self.turn.messages[0]], device: Self.device, format: .abovePrompt
          )
        },
        expected: ["phase": "send", "format": "above_prompt", "displayNow": true], absent: ["phoneId", "stopped"]
      ),
      Case(
        name: "sign-in: a code for the launch's computer and job, refused",
        path: "/cloud/instances/inst-4/sign-ins/job-7/code",
        answer: #"{"state":"pending","verdict":"refused","reason":"That code didn't work. Open sign-in again and paste the new code."}"#,
        call: {
          let outcome = try await $0.sendSignInCode(instanceId: "inst-4", jobId: "job-7", code: "FAKE-CODE")
          XCTAssertEqual(outcome, .refused("That code didn't work. Open sign-in again and paste the new code."))
        },
        expected: ["code": "FAKE-CODE"],
        absent: []
      ),
      Case(
        name: "sign-in: start with the free model instead",
        path: "/cloud/launches/launch-3/free-model",
        answer: #"{"launchId":"launch-3","state":"waiting_for_sign_in"}"#,
        call: { _ = try await $0.startLaunchOnFreeModel("launch-3", modelId: "opencode/ade-free/deepseek-v4.1-flash") },
        expected: ["modelId": "opencode/ade-free/deepseek-v4.1-flash"],
        absent: ["pin", "machineKey"]
      ),
      Case(
        name: "edit: a chat deleted while its computer sleeps",
        path: "/cloud/chats/mk-1/edits",
        answer: #"{"ok":true,"sessionIds":["chat-1"]}"#,
        call: { _ = try await $0.editSavedSessions(machineKey: "mk-1", sessionIds: ["chat-1"], edit: .deleted(permanent: false)) },
        expected: ["sessionIds": ["chat-1"], "edit": ["deleted": true]],
        absent: []
      ),
      Case(
        name: "edit: a snooze ended says so with null",
        path: "/cloud/chats/mk-1/edits",
        answer: #"{"ok":true,"sessionIds":["chat-1"]}"#,
        call: { _ = try await $0.editSavedSessions(machineKey: "mk-1", sessionIds: ["chat-1"], edit: .snoozedUntil(nil)) },
        expected: ["sessionIds": ["chat-1"], "edit": ["snoozedUntil": NSNull()]],
        absent: []
      ),
    ]

    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    defer { CloudAccountStubProtocol.reset() }

    for item in cases {
      CloudAccountStubProtocol.reset()
      CloudAccountStubProtocol.answer = Data(item.answer.utf8)
      try await item.call(client)

      let request = try XCTUnwrap(CloudAccountStubProtocol.request, item.name)
      XCTAssertEqual(request.httpMethod, "POST", item.name)
      XCTAssertEqual(request.url?.host, "account.test", item.name)
      XCTAssertEqual(request.url?.path, item.path, item.name)
      XCTAssertEqual(request.value(forHTTPHeaderField: "X-ADE-Pricing"), "3", item.name)
      let body = try XCTUnwrap(CloudAccountStubProtocol.body, item.name)
      let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any], item.name)
      for (key, value) in item.expected {
        let sent = try XCTUnwrap(json[key], "\(item.name): \(key) missing")
        XCTAssertEqual(sent as? NSObject, value as? NSObject, "\(item.name): \(key)")
      }
      for key in item.absent {
        XCTAssertNil(json[key], "\(item.name): \(key) must be left out")
      }
    }
  }
}

extension CloudAccountRequestTests {
  /// A poll reuses one client: after one 401 and a refresh, the next request
  /// sends the fresh token, never the expired one again.
  func testARefreshedTokenServesTheClientsNextRequests() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    defer { CloudAccountStubProtocol.reset() }
    CloudAccountStubProtocol.reset()
    CloudAccountStubProtocol.expiredBearer = "expired"
    CloudAccountStubProtocol.answer = Data(#"{"data":[]}"#.utf8)
    let refreshes = LockedCounter()
    let client = CloudServerClient(
      baseURL: URL(string: "https://account.test")!,
      token: "expired",
      refreshToken: { refreshes.increment(); return "fresh" },
      session: URLSession(configuration: configuration)
    )

    _ = try await client.instances()
    let poll = client
    _ = try await poll.instances()

    XCTAssertEqual(CloudAccountStubProtocol.bearers, ["Bearer expired", "Bearer fresh", "Bearer fresh"])
    XCTAssertEqual(refreshes.value, 1)
  }

  func testDeleteAnywayKeepsTheLaneWithNoBranch() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    CloudAccountStubProtocol.reset()
    defer { CloudAccountStubProtocol.reset() }
    // The delete answers 200; the read after it answers 404: the computer is gone.
    CloudAccountStubProtocol.goneOnRead = true

    let gone = try await client.deleteInstanceConfirmed("inst-9", keepLane: true)

    XCTAssertTrue(gone)
    let request = try XCTUnwrap(CloudAccountStubProtocol.deleteRequest)
    XCTAssertEqual(request.httpMethod, "DELETE")
    XCTAssertEqual(request.url?.path, "/cloud/instances/inst-9")
    let body = try XCTUnwrap(CloudAccountStubProtocol.deleteBody)
    let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? NSDictionary)
    XCTAssertEqual(json, ["reason": "freed", "keepLane": ["branchRef": NSNull()]] as NSDictionary)
  }

  /// A live phone whose computer doesn't answer (EXTRA-19): the sheet reads it and stops it
  /// on the account server, no machine. The read must see the live phone, and the stop must
  /// name it, so a phone another machine started since is never stopped.
  func testAStrandedPhoneIsReadAndStoppedOnTheAccountServer() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    CloudAccountStubProtocol.reset()
    defer { CloudAccountStubProtocol.reset() }

    CloudAccountStubProtocol.answer = Data(#"{"access":"on","minutes":{"included":1000,"used":5,"left":995},"phone":{"provider":"nomac","id":"ses_1","state":"ready","device":"iphone","readyAt":1,"queueUntil":null,"endReason":null,"stopNotice":null},"recent":[]}"#.utf8)
    let state = try await client.phoneState()
    XCTAssertTrue(state.isReady)
    XCTAssertEqual(state.phone?.id, "ses_1")
    XCTAssertEqual(CloudAccountStubProtocol.request?.httpMethod, "GET")
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.path, "/cloud/phone")

    CloudAccountStubProtocol.answer = Data(#"{"ok":true,"stopped":true}"#.utf8)
    let stopped = try await client.stopPhone(phoneId: "ses_1")
    XCTAssertTrue(stopped)
    let stop = try XCTUnwrap(CloudAccountStubProtocol.deleteRequest)
    XCTAssertEqual(stop.url?.path, "/cloud/phone")
    XCTAssertEqual(URLComponents(url: try XCTUnwrap(stop.url), resolvingAgainstBaseURL: false)?.queryItems, [URLQueryItem(name: "phoneId", value: "ses_1")])
  }
}

extension CloudAccountRequestTests {
  /// The launch gate: "ready" only with a saved pairing, a pin, a live link
  /// that reaches the launch's own computer and the chat listed in the tabs'
  /// project; each other end is a named outcome. A computer the person
  /// workspace rides its own link: no pairing or pin, the same outcomes.
  func testTheLaunchGateOpensOnlyAListedChatOnItsOwnComputer() {
    let project = CloudLaunchProjectRef(accountProjectId: "proj-1", name: "web")
    func look(_ change: (inout CloudLaunchGateLook) -> Void) -> CloudLaunchGateLook {
      var look = CloudLaunchGateLook(paired: true, pinned: true, live: true, reachesAccountKey: true, chatListed: true,
                                     chatInLiveRoster: true, tabsShowLaunchProject: true, launchProject: project)
      change(&look)
      return look
    }
    let cases: [(name: String, look: CloudLaunchGateLook, connectTimedOut: Bool, listTimedOut: Bool, expected: CloudLaunchGateStep)] = [
      ("listed on its own computer", look { _ in }, false, false, .done(.ready)),
      ("a lane launch has no chat to list", look { $0.chatListed = nil }, false, false, .done(.ready)),
      ("another live computer shares its id", look { $0.sharesFleetKey = true }, false, false, .done(.answersAsAnother)),
      ("live never counts after a failed pairing", look { $0.pairingFailure = "Not reachable." }, false, false,
       .done(.pairingFailed("Not reachable."))),
      ("no pairing yet: pair", look { $0.paired = false; $0.pinned = false; $0.live = false }, false, false, .pair),
      ("no pairing in time", look { $0.paired = false; $0.pinned = false; $0.live = false }, true, false, .done(.notAnswering)),
      ("paired, not kept connected: pin", look { $0.pinned = false }, false, false, .pin),
      ("pinned, link not live: wait", look { $0.live = false; $0.reachesAccountKey = false }, false, false, .waitForLink),
      ("link not live in time", look { $0.live = false; $0.reachesAccountKey = false }, true, false, .done(.notAnswering)),
      ("the link reached another computer", look { $0.reachesAccountKey = false }, false, false, .done(.answersAsAnother)),
      ("not listed yet: wait", look { $0.chatListed = false; $0.chatInLiveRoster = false }, false, false, .waitForList),
      ("listed only in the saved rows, before the live roster: wait", look { $0.chatInLiveRoster = false }, false, false, .waitForList),
      ("listed only in the saved rows in time: not listed", look { $0.chatInLiveRoster = false }, false, true, .done(.notListed)),
      ("not listed in time", look { $0.chatListed = false }, false, true, .done(.notListed)),
      ("the tabs show another project", look { $0.chatListed = false; $0.tabsShowLaunchProject = false }, false, false,
       .done(.otherProject(project))),
      ("the chat's project is unknown: wait", look { $0.chatListed = false; $0.tabsShowLaunchProject = nil }, false, false, .waitForList),
      ("focused: no pairing or pin, wait for its own link",
       look { $0.projectLink = true; $0.paired = false; $0.pinned = false; $0.live = false; $0.reachesAccountKey = false }, false, false, .waitForLink),
      ("focused: its own link not live in time",
       look { $0.projectLink = true; $0.paired = false; $0.pinned = false; $0.live = false; $0.reachesAccountKey = false }, true, false,
       .done(.notAnswering)),
      ("focused: listed in its open project", look { $0.projectLink = true; $0.paired = false; $0.pinned = false }, false, false, .done(.ready)),
      ("focused: its link reached another computer", look { $0.projectLink = true; $0.reachesAccountKey = false }, false, false,
       .done(.answersAsAnother)),
      ("focused: its open project is another one, never a silent switch",
       look { $0.projectLink = true; $0.chatListed = false; $0.tabsShowLaunchProject = false }, false, false, .done(.otherProject(project))),
    ]
    for c in cases {
      XCTAssertEqual(CloudLaunchGate.next(c.look, connectTimedOut: c.connectTimedOut, listTimedOut: c.listTimedOut), c.expected, c.name)
    }
  }
}

extension CloudAccountRequestTests {
  /// The setup card of a launch that ended: a cancel is the person's choice,
  /// never a failed step, and nothing still runs. A failure shows on its step.
  /// The computer's boot reports `sign_in`; an `agent` stage comes from its
  /// brain, which has the launch, so the sign-in is behind it (as desktop).
  func testSetupStepsOfAnEndedLaunch() throws {
    let booted = #"{"id":"computer","status":"done"},{"id":"join","status":"done"},{"id":"clone","status":"done"}"#
    let cases: [(name: String, state: String, stages: String, expected: CloudSetupStepStates)] = [
      ("cancelled in the sign-in step: no failed step, no running step", "cancelled",
       #"[\#(booted),{"id":"sign_in","status":"running"}]"#,
       CloudSetupStepStates(computer: .done, repo: .done, signIn: .todo, send: .todo)),
      ("cancelled once the computer's brain had it: the sign-in is done, nothing failed", "cancelled",
       #"[\#(booted),{"id":"agent","status":"pending"}]"#,
       CloudSetupStepStates(computer: .done, repo: .done, signIn: .done, send: .todo)),
      ("cancelled while cloning: the clone reads as not done", "cancelled",
       #"[{"id":"computer","status":"done"},{"id":"join","status":"done"},{"id":"clone","status":"running"}]"#,
       CloudSetupStepStates(computer: .done, repo: .todo, signIn: .todo, send: .todo)),
      ("failed in the sign-in step: the sign-in failed", "failed",
       #"[\#(booted),{"id":"sign_in","status":"failed"}]"#,
       CloudSetupStepStates(computer: .done, repo: .done, signIn: .failed, send: .todo)),
      ("failed once the computer's brain had it: the send failed, never the sign-in", "failed",
       #"[\#(booted),{"id":"agent","status":"pending"}]"#,
       CloudSetupStepStates(computer: .done, repo: .done, signIn: .done, send: .failed)),
    ]
    for c in cases {
      let json = #"{"launchId":"launch-1","state":"\#(c.state)","stages":\#(c.stages)}"#
      let record = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(json.utf8))
      XCTAssertEqual(cloudSetupStepStates(record), c.expected, c.name)
    }
  }
}

extension CloudAccountRequestTests {
  /// What the phone does with a start at 0 credits before any call: send it
  /// (nil) or refuse it, saying so when turning ads on would let a Small run.
  func testStartAtZeroCreditsGoesOutOnlyWhenASmallStillRuns() throws {
    let refused = "This account has no DAEX Cloud credits left this period. Your lanes and chats stay readable."
    let adsOn = #""pricing":{"creditScale":1,"ads":{"available":true,"on":true,"startsOn":true,"noticeSeen":true,"discountPct":20,"windowMinutes":60}}"#
    let adsOff = #""pricing":{"creditScale":1,"ads":{"available":true,"on":false,"startsOn":true,"noticeSeen":true,"discountPct":20,"windowMinutes":60}}"#
    let cases: [(name: String, plan: String, pricing: String?, size: CloudStartSize, expected: String?)] = [
      ("Free, 0 credits, ads on: the Small goes out", #""plan":"free""#, adsOn, .unknown, nil),
      ("Free, 0 credits, ads off: refused, and ads would let a Small run", #""plan":"free""#, adsOff, .unknown, "You're out of DAEX Cloud credits for this period. With ads on, Small computers keep working."),
      ("Free, 0 credits, ads off, a Mac: refused; ads don't help a Mac", #""plan":"free""#, adsOff, .usesCredits, refused),
      ("Pro, 0 credits: Small never uses credits, goes out", #""plan":"paid","planId":"pro""#, adsOff, .small, nil),
      ("Pro, 0 credits, a Mac: refused", #""plan":"paid","planId":"pro""#, adsOn, .usesCredits, refused),
      ("no pricing in the answer: today's refusal", #""plan":"paid","planId":"pro""#, nil, .unknown, refused),
      (
        "Free, refused free plan, ads on: refused, with no ads way-out and no plan to pick",
        #""plan":"free","freePlan":{"state":"refused"}"#, adsOn, .unknown,
        "You're out of DAEX Cloud credits for this period. This computer already used another account's free credits, so this account has no free plan on it. Use DAEX on a computer of your own to get this account's free credits back."
      ),
    ]
    for c in cases {
      let json = #"{\#(c.plan),"hours":{"includedMilli":5000,"leftMilli":0,"usedMilli":5000,"state":"zero"},"credits":{"phoneMilliPerMinute":1000}\#(c.pricing.map { "," + $0 } ?? "")}"#
      let account = try JSONDecoder().decode(CloudPhoneAccount.self, from: Data(json.utf8))
      XCTAssertEqual(cloudOutOfCreditsRefusal(account, size: c.size), c.expected, c.name)
    }
  }
}

extension CloudAccountRequestTests {
  /// What a new computer list leaves the phone with, by each computer's own read.
  func testAListWithoutAComputerKeepsItUntilItsOwnReadSaysGone() async {
    func box(_ id: String, _ status: String = "asleep") -> CloudServerInstance {
      CloudServerInstance(id: id, name: id, status: status, pastDue: false, metadata: ["ade_machine_key": "key-\(id)"])
    }
    let cases: [(name: String, listed: [CloudServerInstance], read: CloudInstanceOwnRead?, expected: [String: String])] = [
      ("listed: kept as the list says", [box("a", "running")], nil, ["a": "running"]),
      ("left out, its own read finds it: kept, fresh", [], .found(box("a", "running")), ["a": "running"]),
      ("left out, its own read fails: kept as it was", [], .unknown, ["a": "asleep"]),
      ("left out, its own read answers 404: forgotten", [], .gone, [:]),
      ("left out, its own read answers deleted: forgotten", [], .found(box("a", "deleted")), [:]),
      ("listed as deleted: forgotten", [box("a", "deleted")], nil, [:]),
    ]
    for c in cases {
      var reads: [String] = []
      let kept = await cloudInstancesAfterList(previous: [box("a")], listed: c.listed) { id in
        reads.append(id)
        return c.read ?? .unknown
      }
      XCTAssertEqual(Dictionary(uniqueKeysWithValues: kept.map { ($0.id, $0.status) }), c.expected, c.name)
      XCTAssertEqual(reads, c.read == nil ? [] : ["a"], "\(c.name): reads only a computer the list left out")
    }
  }
}

extension CloudAccountRequestTests {
  /// A Wake pressed while the computer goes to sleep: the start waits for that
  /// sleep. Sent before it, the start does nothing and the sleep wins.
  @MainActor func testAWakeWaitsForTheSleepTheComputerAnnounced() async {
    func box(_ status: String) -> CloudServerInstance {
      CloudServerInstance(id: "a", name: "a", status: status, pastDue: false, metadata: [:])
    }
    let running = CloudInstanceOwnRead.found(box("running"))
    let cases: [(name: String, reads: [CloudInstanceOwnRead], expected: String?)] = [
      ("it falls asleep", [running, .unknown, .found(box("stopping")), .found(box("sleeping")), running], "sleeping"),
      ("it still runs after the wait", [running], "running"),
      ("it is deleted", [running, .gone, running], nil),
    ]
    for c in cases {
      var left = c.reads
      let after = await cloudInstanceAfterAnnouncedSleep(box("running"), pause: {}, isBack: { false }) { _ in
        left.count > 1 ? left.removeFirst() : left[0]
      }
      XCTAssertEqual(after?.status, c.expected, c.name)
    }
    var pauses = 0
    let back = await cloudInstanceAfterAnnouncedSleep(box("running"), pause: { pauses += 1 }, isBack: { pauses == 3 }) { _ in running }
    XCTAssertEqual(back?.status, "running")
    XCTAssertEqual(pauses, 3, "a computer back on its link ends the wait")
  }
}

extension CloudAccountRequestTests {
  /// Which phone a chat's proof names, from the chat's own phone status.
  func testAChatHoldingALivePhoneNamesItEvenWithAStaleAccountRead() async throws {
    func status(_ phone: String?, state: String = "ready", heldBy chat: String? = "chat-2") throws -> CloudIphoneStatus {
      let phoneJSON = phone.map { #","phone":{"id":"\#($0)","state":"\#(state)","device":"iphone"}"# } ?? ""
      let chatJSON = chat.map { #","chatSessionId":"\#($0)""# } ?? ""
      let json = #"{"access":"on","capabilities":[],"supported":true\#(phoneJSON)\#(chatJSON)}"#
      return try JSONDecoder().decode(CloudIphoneStatus.self, from: Data(json.utf8))
    }
    let cases: [(name: String, named: String?, phoneOn: Bool, status: CloudIphoneStatus?, reads: Bool, expected: String?)] = [
      ("a live phone with a stale account read: the proof carries the phoneId", nil, true, try status("phone-1"), true, "phone-1"),
      ("the account read names it: the proof carries it", "phone-1", true, try status("phone-1"), true, "phone-1"),
      ("another chat holds it: no phoneId", nil, true, try status("phone-1", heldBy: "chat-9"), true, nil),
      ("it ended: no phoneId", "phone-1", true, try status("phone-1", state: "ended"), true, nil),
      ("no phone: no phoneId", nil, true, try status(nil, heldBy: nil), true, nil),
      ("the status read failed: no phoneId", nil, true, nil, true, nil),
      ("no iPhone on the account and none named: no read", nil, false, try status("phone-1"), false, nil),
    ]
    for c in cases {
      var read = false
      let held = await cloudHeldPhoneId(sessionId: "chat-2", named: c.named, phoneOn: c.phoneOn) {
        read = true
        return c.status
      }
      XCTAssertEqual(held, c.expected, c.name)
      XCTAssertEqual(read, c.reads, "\(c.name): reads the status only while a phone can be live")
    }
  }
}

extension CloudAccountRequestTests {
  /// The lane list after a lane's computer changes: a lane a new computer
  /// took is not "Computer deleted", and the DAEX Cloud picker keeps the
  /// workspace cloud computer's lanes when it sleeps.
  func testTheLaneListFollowsTheComputerThatHoldsTheLane() throws {
    let saved = ADECloudMachine.savedFleetKeyPrefix + "old-key"
    func box(laneId: String) -> CloudServerInstance {
      // A new computer that has not joined the account yet: no machine key.
      CloudServerInstance(id: "new", name: "new", status: "sleeping", pastDue: false, metadata: ["ade_lane_id": laneId])
    }
    let deletedCases: [(name: String, laneId: String, instances: [CloudServerInstance], expected: Bool)] = [
      ("deleted computer, no computer holds the lane", workRemoteLaneId(machineKey: saved, laneId: "say"), [], true),
      ("deleted computer, a new computer took the lane", workRemoteLaneId(machineKey: saved, laneId: "say"), [box(laneId: "say")], false),
      ("deleted computer, a new computer holds another lane", workRemoteLaneId(machineKey: saved, laneId: "say"), [box(laneId: "other")], true),
      ("a live computer's lane", workRemoteLaneId(machineKey: "machine:abc", laneId: "say"), [], false),
    ]
    for c in deletedCases {
      XCTAssertEqual(cloudLaneComputerDeleted(laneId: c.laneId, instances: c.instances), c.expected, c.name)
    }

    // The chat header of a deleted computer's chat follows the new computer
    // a message made for its lane (coming up), and reads deleted otherwise.
    func row(machineKey: String, laneId: String) throws -> CloudSavedChatRow {
      try JSONDecoder().decode(CloudSavedChatRow.self, from: Data(#"{"machineKey":"\#(machineKey)","chatId":"c","laneId":"\#(laneId)"}"#.utf8))
    }
    let chats = [try row(machineKey: "Old-Key", laneId: "say"), try row(machineKey: "other-key", laneId: "other")]
    let gone = CloudServerInstance(id: "gone", name: nil, status: "deleted", pastDue: false, metadata: ["ade_lane_id": "say"])
    let replacementCases: [(name: String, instances: [CloudServerInstance], expected: String?)] = [
      ("no computer holds the lane", [], nil),
      ("a new computer took the lane", [box(laneId: "say")], "new"),
      ("a new computer holds another computer's lane", [box(laneId: "other")], nil),
      ("the lane's computer is gone", [gone], nil),
    ]
    for c in replacementCases {
      XCTAssertEqual(cloudLaneReplacementInstance(savedAccountKey: "old-key", chats: chats, instances: c.instances)?.id, c.expected, c.name)
    }

    // A follow stops reading the computer list once the start settled: on, or ended without it.
    func state(_ status: String, joined: Bool = true) -> CloudServerInstance {
      CloudServerInstance(id: "c", name: nil, status: status, pastDue: false, metadata: joined ? ["ade_machine_key": "new-key"] : [:])
    }
    let settledCases: [(name: String, box: CloudServerInstance?, sawComingUp: Bool, expected: Bool)] = [
      ("no computer yet", nil, false, false),
      ("asleep, before the wake starts", state("sleeping"), false, false),
      ("starting (a Mac's minutes)", state("starting"), true, false),
      ("on and joined", state("running"), true, true),
      ("running but not joined yet: the chat hasn't moved", state("running", joined: false), false, false),
      ("asleep again after starting: the start failed", state("sleeping"), true, true),
      ("deleted", state("deleted"), false, true),
    ]
    for c in settledCases {
      XCTAssertEqual(cloudFollowSettled(c.box, sawComingUp: c.sawComingUp), c.expected, c.name)
    }
    // A computer that joined after the account's machine list was read makes the phone read that list again.
    XCTAssertEqual(cloudJoinedMachineKeys([state("running"), state("deleted")], accountMachineKeys: []), ["new-key"])
    XCTAssertEqual(cloudJoinedMachineKeys([state("running")], accountMachineKeys: ["NEW-KEY"]), [])

    // The open chat moves to that computer once it lists the chat (same chat id, its own project).
    func chat(_ machineKey: String, project: String? = "p-new") throws -> CloudSavedChatRow {
      let projectField = project.map { #","projectId":"\#($0)","projectRoot":"/w/r""# } ?? ""
      return try JSONDecoder().decode(CloudSavedChatRow.self, from: Data(#"{"machineKey":"\#(machineKey)","chatId":"c"\#(projectField)}"#.utf8))
    }
    let devices = ["new-key": "dev-new"]
    let movedCases: [(name: String, chats: [CloudSavedChatRow], expected: String?)] = [
      ("still under the deleted computer", [try chat("Old-Key")], nil),
      ("under both while it moves: it stays until the old copy is gone", [try chat("Old-Key"), try chat("new-key")], nil),
      ("listed under the joined computer", [try chat("New-Key")], "dev-new"),
      ("listed under a computer the account doesn't name yet", [try chat("unknown-key")], nil),
      ("no project on the new copy", [try chat("new-key", project: nil)], nil),
    ]
    for c in movedCases {
      let moved = cloudMovedSavedChat(chatId: "c", savedAccountKey: "old-key", chats: c.chats, deviceIdByMachineKey: devices)
      XCTAssertEqual(moved?.deviceId, c.expected, c.name)
      if c.expected != nil { XCTAssertEqual(moved?.projectId, "p-new", c.name) }
    }

    func lane(_ id: String, _ type: String = "worktree") -> LaneSummary {
      RemoteRosterLane(id: id, name: id, color: nil, icon: nil, laneType: type, branchRef: "ade/\(id)").asLaneSummary()
    }
    let listed = [lane(workRemoteLaneId(machineKey: "machine:other", laneId: "a"))]
    let workspaceLanes = [lane("main", "primary"), lane("say-one-word"), lane("a")]
    let pickerCases: [(name: String, workspaceCloudKey: String?, expected: [String])] = [
      ("workspace on a personal computer: the fleet's lanes only", nil, listed.map(\.id)),
      (
        "focused cloud computer: its lanes join, no main checkout, no lane twice",
        "machine:projectLink",
        listed.map(\.id) + [workRemoteLaneId(machineKey: "machine:projectLink", laneId: "say-one-word")]
      ),
    ]
    for c in pickerCases {
      XCTAssertEqual(
        workNewChatCloudLanes(listed: listed, workspaceCloudKey: c.workspaceCloudKey, workspaceLanes: workspaceLanes).map(\.id),
        c.expected,
        c.name
      )
    }
  }
}

extension CloudAccountRequestTests {
  /// A cancel deletes a used launch computer only with the person's confirm
  /// (`?deleteComputer=1`); without it the server keeps the computer and the
  /// answer names it (`keptComputerId`).
  func testACancelDeletesAUsedComputerOnlyWithTheConfirm() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    defer { CloudAccountStubProtocol.reset() }

    let kept = "Cancelled. Someone used its computer, so DAEX kept it. Your computer is still there with your work."
    let cases: [(name: String, confirm: Bool, answer: String, keptId: String?)] = [
      ("no confirm: the server keeps a used computer", false, #"{"launchId":"l-1","state":"cancelled","keptComputerId":"inst-9","error":"\#(kept)"}"#, "inst-9"),
      ("the person's yes: the computer goes", true, #"{"launchId":"l-1","state":"cancelled","keptComputerId":null,"error":null}"#, nil),
    ]
    for c in cases {
      CloudAccountStubProtocol.reset()
      CloudAccountStubProtocol.answer = Data(c.answer.utf8)
      let record = try await client.cancelLaunch("l-1", deleteComputer: c.confirm)
      let request = try XCTUnwrap(CloudAccountStubProtocol.deleteRequest, c.name)
      XCTAssertEqual(request.url?.path, "/cloud/launches/l-1", c.name)
      // The confirm is the request's `deleteComputer`: there only with the person's yes (other items may ride along).
      let items = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
      XCTAssertEqual(items.filter { $0.name == "deleteComputer" }.map(\.value), c.confirm ? ["1"] : [], c.name)
      // Without these two the server sends a Codex or Antigravity sign-in step as one for the desktop.
      XCTAssertTrue(items.contains(URLQueryItem(name: "codexTerminal", value: "1")), c.name)
      XCTAssertTrue(items.contains(URLQueryItem(name: "antigravityRemote", value: "1")), c.name)
      XCTAssertEqual(record.keptComputerId, c.keptId, c.name)
    }

    // A held message's step comes from the chat calls.
    CloudAccountStubProtocol.reset()
    CloudAccountStubProtocol.answer = Data(#"{"messages":[]}"#.utf8)
    _ = try await client.queuedMessages(machineKey: "m-1", chatId: "c-1")
    let held = try XCTUnwrap(CloudAccountStubProtocol.request?.url)
    XCTAssertEqual(URLComponents(url: held, resolvingAgainstBaseURL: false)?.queryItems, [
      URLQueryItem(name: "codexTerminal", value: "1"), URLQueryItem(name: "antigravityRemote", value: "1"),
    ])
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
}

extension CloudAccountRequestTests {
  /// Pricing v3: when a reply asks for its ad, which reply shows the ads
  /// notice, and when the words may say ads are on. Where the server
  /// delivers the notice (`noticeDue` present), only the reply asked while it
  /// was due shows it, and ads follow; ask-first places and older servers are
  /// as before.
  func testTheAdsNoticeShowsOnTheReplyThatDeliveredIt() throws {
    func ads(_ fields: String) throws -> CloudPricingState.Ads {
      try JSONDecoder().decode(CloudPricingState.Ads.self, from: Data(#"{"available":true,"discountPct":20,"windowMinutes":60,\#(fields)}"#.utf8))
    }
    // (name, ads, asks, says on, the delivering reply's notice, another reply's notice)
    let cases: [(name: String, fields: String, asks: Bool, saysOn: Bool, delivering: Bool?, other: Bool?)] = [
      ("starts on, notice due, price with ads", #""on":true,"startsOn":true,"noticeSeen":false,"noticeDue":true"#, true, true, true, nil),
      ("starts on, notice due, past the first day", #""on":false,"startsOn":true,"noticeSeen":false,"noticeDue":true"#, true, false, true, nil),
      ("starts on, delivered, no answer: its reply keeps the card, the next shows ads", #""on":true,"startsOn":true,"noticeSeen":false,"noticeDue":false"#, true, true, true, nil),
      ("an answer of yes", #""on":true,"startsOn":true,"noticeSeen":true,"noticeDue":false"#, true, true, nil, nil),
      ("turned off", #""on":false,"startsOn":true,"noticeSeen":true,"noticeDue":false"#, false, false, nil, nil),
      ("ask-first place, not answered", #""on":false,"startsOn":false,"noticeSeen":false,"noticeDue":false"#, false, false, false, false),
      ("older server, starts on, not answered", #""on":false,"startsOn":true,"noticeSeen":false"#, false, true, true, true),
    ]
    for c in cases {
      let a = try ads(c.fields)
      XCTAssertEqual(a.replyAsks, c.asks, "asks: \(c.name)")
      XCTAssertEqual(a.saysOn, c.saysOn, "says on: \(c.name)")
      XCTAssertEqual(a.replyNotice(turnKey: "c:t1", deliveryTurn: "c:t1", answeredHere: false), c.delivering, "delivering reply: \(c.name)")
      XCTAssertEqual(a.replyNotice(turnKey: "c:t2", deliveryTurn: "c:t1", answeredHere: false), c.other, "another reply: \(c.name)")
      XCTAssertNil(a.replyNotice(turnKey: "c:t1", deliveryTurn: "c:t1", answeredHere: true), "answered here: \(c.name)")
    }
  }
}

private final class LockedCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func increment() { lock.withLock { count += 1 } }
}

private final class ConditionalETagStubProtocol: URLProtocol {
  private static let lock = NSLock()
  private static var handlerStorage: ((URLRequest) -> (Int, [String: String], Data))?
  private static var recordedStorage: [URLRequest] = []

  static var recorded: [URLRequest] {
    lock.withLock { recordedStorage }
  }

  static func install(_ handler: @escaping (URLRequest) -> (Int, [String: String], Data)) {
    lock.withLock {
      recordedStorage = []
      handlerStorage = handler
    }
  }

  static func reset() {
    lock.withLock {
      recordedStorage = []
      handlerStorage = nil
    }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let handler: ((URLRequest) -> (Int, [String: String], Data))? = Self.lock.withLock {
      Self.recordedStorage.append(request)
      return Self.handlerStorage
    }
    guard let handler, let url = request.url else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    let (status, headers, data) = handler(request)
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    if !data.isEmpty {
      client?.urlProtocol(self, didLoad: data)
    }
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

extension CloudAccountRequestTests {
  private static func jwtWithSub(_ sub: String?) -> String {
    func b64url(_ dict: [String: Any]) -> String {
      let data = try! JSONSerialization.data(withJSONObject: dict)
      return data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
    }
    let header = b64url(["alg": "RS256", "typ": "JWT"])
    let payload = b64url(sub.map { ["sub": $0] } ?? ["aud": "test"])
    return "\(header).\(payload).sig"
  }

  func testConditionalETagCacheScopesByJwtSubAndSurvivesEviction() {
    let cache = AccountConditionalETagCache(maxEntries: 2)
    XCTAssertEqual(AccountConditionalETagCache.jwtSubjectScope(from: Self.jwtWithSub("user_a")), "user_a")
    XCTAssertNil(AccountConditionalETagCache.jwtSubjectScope(from: Self.jwtWithSub(nil)))
    XCTAssertNil(AccountConditionalETagCache.jwtSubjectScope(from: "not-a-jwt"))

    cache.store(subject: "user_a", url: "https://a/1", etag: "\"e1\"", data: Data("one".utf8))
    cache.store(subject: "user_b", url: "https://a/1", etag: "\"e2\"", data: Data("two".utf8))
    XCTAssertEqual(cache.lookup(subject: "user_a", url: "https://a/1")?.etag, "\"e1\"")
    XCTAssertEqual(cache.lookup(subject: "user_b", url: "https://a/1")?.etag, "\"e2\"")

    // Pre-await capture survives LRU eviction while in flight, and touch restores it.
    let captured = cache.lookup(subject: "user_a", url: "https://a/1")
    cache.store(subject: "user_c", url: "https://a/3", etag: "\"e3\"", data: Data("three".utf8))
    XCTAssertNil(cache.lookup(subject: "user_a", url: "https://a/1"))
    if let captured {
      cache.touch(subject: "user_a", url: "https://a/1", entry: captured)
    }
    XCTAssertEqual(cache.lookup(subject: "user_a", url: "https://a/1")?.etag, "\"e1\"")

    cache.removeAll()
    XCTAssertNil(cache.lookup(subject: "user_a", url: "https://a/1"))
  }

  func testCloudBootstrapConditional304And404Fallback() async throws {
    AccountConditionalETagCache.shared.removeAll()
    defer {
      ConditionalETagStubProtocol.reset()
      AccountConditionalETagCache.shared.removeAll()
    }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ConditionalETagStubProtocol.self]
    let session = URLSession(configuration: config)
    let tokenA = Self.jwtWithSub("user_boot_a")
    let tokenB = Self.jwtWithSub("user_boot_b")
    let clientA = CloudServerClient(baseURL: URL(string: "https://boot.test")!, token: tokenA, session: session)
    let clientB = CloudServerClient(baseURL: URL(string: "https://boot.test")!, token: tokenB, session: session)

    let bootstrapJson = Data(#"{"machines":{"machines":[{"machineKey":"m-1","online":true,"reachableEndpoints":[]}]},"account":{"plan":"max","hours":{"state":"ok","usedMilli":0,"includedMilli":1000,"leftMilli":1000},"dueForDeletion":[]},"instances":{"data":[{"id":"inst-1","name":"box","status":"running","pastDue":false,"metadata":{}}]}}"#.utf8)
    ConditionalETagStubProtocol.install { request in
      if request.value(forHTTPHeaderField: "If-None-Match") == "\"boot-a\"" {
        return (304, [:], Data())
      }
      if request.url?.query == "instances=0" {
        return (404, [:], Data(#"{"error":{"code":"not_found"}}"#.utf8))
      }
      let tag = (request.value(forHTTPHeaderField: "Authorization")?.contains(tokenB) == true) ? "\"boot-b\"" : "\"boot-a\""
      return (200, ["ETag": tag], bootstrapJson)
    }

    let first = try await clientA.bootstrap(includeInstances: true)
    XCTAssertEqual(first?.machines.machines.map(\.machineKey), ["m-1"])
    XCTAssertEqual(first?.instances?.map(\.id), ["inst-1"])

    let second = try await clientA.bootstrap(includeInstances: true)
    XCTAssertEqual(second?.machines.machines.map(\.machineKey), ["m-1"])

    // Different account must not send user_boot_a's ETag.
    _ = try await clientB.bootstrap(includeInstances: true)

    // 404 returns nil for older Worker fallback.
    let olderWorker = try await clientA.bootstrap(includeInstances: false)
    XCTAssertNil(olderWorker)

    let sentTags = ConditionalETagStubProtocol.recorded.map { $0.value(forHTTPHeaderField: "If-None-Match") }
    XCTAssertEqual(sentTags, [nil, "\"boot-a\"", nil, nil])
  }

  func testAccountDirectoryAndAttentionRelayConditional304() async throws {
    AccountConditionalETagCache.shared.removeAll()
    defer {
      ConditionalETagStubProtocol.reset()
      AccountConditionalETagCache.shared.removeAll()
    }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ConditionalETagStubProtocol.self]
    let session = URLSession(configuration: config)
    let token = Self.jwtWithSub("user_cond_1")

    let machinesJson = Data(#"{"machines":[{"machineKey":"mac-1","online":true,"reachableEndpoints":[]}]}"#.utf8)
    let snapshotJson = Data(#"{"contractVersion":1,"streamId":"s-1","revision":5,"generatedAt":"2026-12-04T00:00:00.000Z","items":[],"tombstones":[]}"#.utf8)
    ConditionalETagStubProtocol.install { request in
      let path = request.url?.path ?? ""
      if path == "/account/machines" {
        if request.value(forHTTPHeaderField: "If-None-Match") == "\"m-etag-1\"" {
          return (304, [:], Data())
        }
        return (200, ["ETag": "\"m-etag-1\""], machinesJson)
      }
      if path == "/attention/account/snapshot" {
        if request.value(forHTTPHeaderField: "If-None-Match") == "\"att-0-5-abc\"" {
          return (304, [:], Data())
        }
        return (200, ["ETag": "\"att-0-5-abc\""], snapshotJson)
      }
      return (404, [:], Data())
    }

    let dirClient = AccountDirectoryClient(session: session)
    let firstMachines = try await dirClient.fetchMachineList(baseURL: URL(string: "https://dir.test")!, token: token)
    let secondMachines = try await dirClient.fetchMachineList(baseURL: URL(string: "https://dir.test")!, token: token)
    XCTAssertEqual(firstMachines.machines.map(\.machineKey), ["mac-1"])
    XCTAssertEqual(secondMachines.machines.map(\.machineKey), ["mac-1"])

    let relayClient = AccountAttentionRelayClient(session: session)
    let firstSnap = try await relayClient.fetchSnapshot(baseURL: URL(string: "https://relay.test")!, token: token, since: 0)
    let secondSnap = try await relayClient.fetchSnapshot(baseURL: URL(string: "https://relay.test")!, token: token, since: 0)
    XCTAssertEqual(firstSnap.revision, 5)
    XCTAssertEqual(secondSnap.revision, 5)

    let tags = ConditionalETagStubProtocol.recorded.map { $0.value(forHTTPHeaderField: "If-None-Match") }
    XCTAssertEqual(tags, [nil, "\"m-etag-1\"", nil, "\"att-0-5-abc\""])

    // Anti-resurrection: clearing the cache while a conditional request is in
    // flight must prevent `recordSuccess` from re-inserting the old account's ETag.
    var inFlightReq = URLRequest(url: URL(string: "https://dir.test/account/machines")!)
    inFlightReq.httpMethod = "GET"
    let lookup = AccountConditionalETagCache.shared.prepare(
      request: &inFlightReq,
      bearerToken: token,
      enabled: true
    )
    AccountConditionalETagCache.shared.removeAll()
    let okResp = HTTPURLResponse(
      url: inFlightReq.url!,
      statusCode: 200,
      httpVersion: nil,
      headerFields: ["ETag": "\"stale-after-signout\""]
    )!
    AccountConditionalETagCache.shared.recordSuccess(http: okResp, data: machinesJson, lookup: lookup)
    XCTAssertNil(
      AccountConditionalETagCache.shared.lookup(
        subject: "user_cond_1",
        url: "https://dir.test/account/machines"
      )
    )
  }

  func testOpenBundleUnsupportedErrorMatcherNeverMatchesNotFoundOrNotAllowed() {
    func err(_ message: String) -> NSError {
      NSError(domain: "ADE", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
    XCTAssertTrue(syncIsOpenBundleUnsupportedError(err("Action 'chat.openBundle' is not exposed")))
    XCTAssertTrue(syncIsOpenBundleUnsupportedError(err("Action 'chat.openBundle' is not callable")))
    XCTAssertTrue(syncIsOpenBundleUnsupportedError(err("Action 'chat.openBundle' is unavailable on this host")))
    XCTAssertTrue(syncIsOpenBundleUnsupportedError(err("Unknown action: chat.openBundle")))
    XCTAssertTrue(syncIsOpenBundleUnsupportedError(err("Unsupported action")))
    XCTAssertFalse(syncIsOpenBundleUnsupportedError(err("Chat session 'abc' was not found")))
    XCTAssertFalse(syncIsOpenBundleUnsupportedError(err("Action is not allowed for viewer")))
  }

  /// Wire contract: `GET /cloud/account` sends `sponsoredCards.timed` with only `everyMinutes`
  /// (never `gapMinutes`) and `POST /cloud/sponsored/ad` sends `routed` + `proved`.
  func testSponsoredCardRulesAndRoutedAnswerDecodeServerContract() throws {
    let accountJson = """
      {
        "plan": "paid",
        "planId": "max",
        "hours": { "includedMilli": 20000, "leftMilli": 15000, "usedMilli": 5000, "state": "ok" },
        "sponsoredCards": {
          "activeMinutes": 5,
          "timed": { "everyMinutes": 15 },
          "routed": { "gapMinutes": 5, "parentChats": ["chat-parent-1"] }
        }
      }
      """
    let account = try JSONDecoder().decode(CloudPhoneAccount.self, from: Data(accountJson.utf8))
    XCTAssertEqual(account.sponsoredCards?.activeMinutes, 5)
    XCTAssertEqual(account.sponsoredCards?.timed?.everyMinutes, 15)
    XCTAssertEqual(account.sponsoredCards?.routed?.gapMinutes, 5)
    XCTAssertEqual(account.sponsoredCards?.routed?.parentChats, ["chat-parent-1"])

    let routedAnswerJson = """
      {
        "ad": {
          "id": "ad-1",
          "brand": "Neon",
          "title": "Serverless Postgres",
          "text": "Instant branching.",
          "cta": "Try free",
          "clickUrl": "https://code.trygravity.ai/clk/1",
          "impUrl": "https://code.trygravity.ai/imp/1",
          "test": false
        },
        "key": "routed:1700000000000",
        "routed": { "instanceId": "inst-lane", "laneName": "Primary", "chatId": "chat-lane" },
        "proved": true
      }
      """
    let answer = try JSONDecoder().decode(CloudSponsoredAdAnswer.self, from: Data(routedAnswerJson.utf8))
    XCTAssertEqual(answer.proved, true)
    XCTAssertEqual(answer.key, "routed:1700000000000")
    XCTAssertEqual(answer.routed?.instanceId, "inst-lane")
    XCTAssertEqual(answer.routed?.chatId, "chat-lane")
    XCTAssertEqual(cloudSponsoredLaneDisplayName(answer.routed?.laneName), "Main checkout")
    XCTAssertNotNil(answer.shownAd)
  }

  func testLiveStatusAndPhoneStatusDecodeFromOlderAndNewerServers() throws {
    let older = try JSONDecoder().decode(CloudComputerLiveStatus.self, from: Data(#"{"status":"running","awakeSince":1,"activity":{"busy":true,"runningAgents":1},"memory":"healthy","disk":{"usedBytes":10,"limitBytes":20}}"#.utf8))
    XCTAssertEqual(older.activity?.runningAgents, 1)
    XCTAssertNil(older.cpu)
    XCTAssertNil(older.memoryUsage)
    XCTAssertNil(older.runCost)
    XCTAssertNil(older.verdicts)

    let newer = try JSONDecoder().decode(CloudComputerLiveStatus.self, from: Data(#"""
    {"status":"running","verdicts":{"cpu":"healthy","memory":"pressure","disk":7,"overall":"healthy"},
     "cpu":{"percent":24.5,"cores":4,"at":3,"history":[{"at":2,"value":30},{"at":1,"value":"bad"},{"at":1,"value":18.2}]},
     "memoryUsage":{"usedBytes":6871947673,"limitBytes":17179869184,"at":3,"history":[]},
     "runCost":{"accruedMilli":9600,"rateMilliPerHour":32000,"computedAt":3,"estimated":true},
     "restarts":"two"}
    """#.utf8))
    XCTAssertEqual(newer.verdicts?.memory, "pressure")
    XCTAssertNil(newer.verdicts?.disk, "an odd verdict drops alone")
    XCTAssertEqual(newer.cpu?.percent, 24.5)
    XCTAssertEqual(newer.cpu?.history.map(\.value), [18.2, 30], "a bad entry drops alone; the rest stay, oldest first")
    XCTAssertEqual(newer.memoryUsage?.limitBytes, 17179869184)
    XCTAssertEqual(newer.runCost?.accruedMilli, 9600)
    XCTAssertEqual(newer.runCost?.estimated, true)
    XCTAssertNil(newer.restarts)

    let olderPhone = try JSONDecoder().decode(CloudIphoneStatus.self, from: Data(#"{"access":"on","supported":true,"capabilities":[],"phone":{"id":"p1","state":"ready","device":"iphone","idleSeconds":120}}"#.utf8))
    XCTAssertNil(olderPhone.phone?.personAt)
    XCTAssertTrue(olderPhone.toolchains.isEmpty)
    XCTAssertNil(olderPhone.chatUse)

    let newerPhone = try JSONDecoder().decode(CloudIphoneStatus.self, from: Data(#"{"access":"on","supported":true,"capabilities":[],"phone":{"id":"p1","state":"ready","device":"iphone","personAt":5},"lastActivityAt":4,"abilities":["tests"],"toolchains":[{"xcode":"27.2","sdk":"iOS 27.2","buildsBeforePhone":true,"lacks":["metal"]}],"chatUse":{"minutes":14.2,"seconds":852,"phones":1},"recent":[null,{"startedAt":1,"endedAt":null,"minutes":14,"device":"iphone"},7]}"#.utf8))
    XCTAssertEqual(newerPhone.phone?.personAt, 5)
    XCTAssertEqual(newerPhone.lastActivityAt, 4)
    XCTAssertEqual(newerPhone.toolchains.first?.buildsBeforePhone, true)
    XCTAssertEqual(newerPhone.toolchains.first?.lacks, ["metal"])
    XCTAssertEqual(newerPhone.chatUse?.phones, 1)
    XCTAssertEqual(newerPhone.recent.map(\.minutes), [14], "odd entries drop alone; the valid run stays")

    // Borrowed computers: older servers omit `runnerChatId`; newer ones send it, and where the chat lives.
    let instance = { (json: String) in try JSONDecoder().decode(CloudServerInstance.self, from: Data(json.utf8)) }
    let own = try instance(#"{"id":"inst-lane","name":"Fix wake","status":"running","pastDue":false,"metadata":{"ade_lane_id":"lane-1"}}"#)
    XCTAssertFalse(own.isBorrowed)
    let borrowed = try instance(#"{"id":"inst-mac-1","name":"DAEX Cloud Mac","status":"running","pastDue":false,"metadata":{},"os":"mac","resources":{"cpu":6,"memory":8,"disk":20},"runnerChatId":"chat-borrowed-1","runnerProjectOrigin":"github.com/Acme/App","runnerChatInstanceIds":["inst-lane"]}"#)
    let machine = try XCTUnwrap(cloudPhoneMachine(from: borrowed))
    XCTAssertEqual(machine.runnerChatId, "chat-borrowed-1")
    XCTAssertEqual(machine.runnerProjectOrigin, "github.com/acme/app")
    XCTAssertEqual(machine.runnerChatInstanceIds, ["inst-lane"])
    XCTAssertNil(own.runnerChatInstanceIds)
    XCTAssertTrue(machine.isBorrowed)
    XCTAssertFalse(machine.noLane, "a borrowed computer must not read as a legacy no-lane computer")
  }

  /// Contract: a chat link or push notification for a resting (asleep/stopped)
  /// DAEX Cloud computer opens the saved copy directly without prompting to wake.
  func testRestingCloudChatLinkOpensSavedCopyWithoutWaking() throws {
    let saved = try JSONDecoder().decode(
      CloudSavedChatRow.self,
      from: Data(#"{"machineKey":"mk-cloud-1","chatId":"chat-1","laneId":"lane-1","laneName":"Fix wake","projectId":"proj-1","projectKey":"github.com/acme/app","title":"Fix wake","provider":"claude","toolType":"claude-chat","status":"idle","updatedAt":1700000000000,"lead":{"v":1,"promotedAt":"2026-12-25T10:00:00.000Z","avatar":{"color":"teal"}}}"#.utf8)
    )
    // A Lead stays one at rest; a newer or broken role never costs the row, and only null says "no Lead".
    XCTAssertEqual(saved.lead?.promotedAt, "2026-12-25T10:00:00.000Z")
    XCTAssertTrue(saved.saysLead)
    for (field, says) in [(#","lead":"later""#, false), ("", false), (#","lead":null"#, true)] {
      let row = try JSONDecoder().decode(CloudSavedChatRow.self, from: Data(#"{"machineKey":"mk","chatId":"c","updatedAt":1\#(field)}"#.utf8))
      XCTAssertNil(row.lead)
      XCTAssertEqual(row.saysLead, says, field)
    }
    // An older server sends none of the crew's facts; a newer one sends them all.
    XCTAssertTrue(saved.reportingTakenOver == nil && saved.restLine == nil)
    let crew = try JSONDecoder().decode(CloudSavedChatRow.self, from: Data(#"{"machineKey":"mk","chatId":"c","updatedAt":1,"startedAt":"2026-12-25T09:00:00.000Z","statusNote":"Fixes the login","restLine":"Waiting for PR #7","spawnKind":"peer","parentChatId":"chat-1","reportingTakenOver":false}"#.utf8))
    XCTAssertEqual([crew.startedAt, crew.statusNote, crew.restLine], ["2026-12-25T09:00:00.000Z", "Fixes the login", "Waiting for PR #7"])
    XCTAssertEqual(crew.reportingTakenOver, false)
    let lookup = CloudSavedChatLookup(copy: saved, computerDeleted: false, failed: false)
    XCTAssertEqual(
      ownedLinkSavedChatAnswer(lookup, copyLaneId: "lane-1", stage: .notConnected, computerResting: true),
      .openCopy
    )
    // Non-resting unconnected machine still carries on to pair/connect.
    XCTAssertEqual(
      ownedLinkSavedChatAnswer(lookup, copyLaneId: "lane-1", stage: .notConnected, computerResting: false),
      .carryOn
    )
  }

  /// Contracts C1/C2/C3: bot_computer_gone decodes as a typed refusal,
  /// activeBotLaunches filters out non-bot launches from older servers, and
  /// person-made scout starts carry adProof while agent-made ones do not.
  func testScoutCloudLaunchContracts() async throws {
    let goneBody = Data(#"{"error":{"code":"bot_computer_gone","message":"Gone."}}"#.utf8)
    let failure = cloudServerFailure(status: 409, body: goneBody)
    guard case .refused(let code, _, _) = failure else {
      return XCTFail("Expected .refused for bot_computer_gone, got \(failure)")
    }
    XCTAssertEqual(code, CloudRefusalCode.botComputerGone)

    let personBody = await SyncService.botCloudLaunchBody(
      botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Triage",
      projectOrigin: "github.com/acme/app",
      madeByPerson: true,
      launchId: "launch-bot-1",
      clientSendId: "send-1",
      sizeId: "medium"
    )
    let personJson = try JSONSerialization.jsonObject(with: JSONEncoder().encode(personBody)) as? [String: Any]
    XCTAssertEqual(personJson?["kind"] as? String, "bot")
    XCTAssertEqual(personJson?["sizeId"] as? String, "medium", "the picked size must reach the server, which bills it")
    let adProof = personJson?["adProof"] as? [String: String]
    XCTAssertEqual(adProof?["chatId"], "launch-bot-1")
    XCTAssertEqual(adProof?["messageId"], "send-1")

    let agentBody = await SyncService.botCloudLaunchBody(
      botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Triage",
      projectOrigin: nil,
      madeByPerson: false,
      launchId: "launch-bot-2",
      clientSendId: "send-2"
    )
    let agentJson = try JSONSerialization.jsonObject(with: JSONEncoder().encode(agentBody)) as? [String: Any]
    XCTAssertNil(agentJson?["adProof"], "agent-created scout must never carry person adProof")

    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    CloudAccountStubProtocol.reset()
    CloudAccountStubProtocol.answer = Data(#"""
    {"launches":[
      {"launchId":"chat-1","state":"making","kind":"chat"},
      {"launchId":"bot-other","state":"joining","kind":"bot","bot":{"botId":"bot_bbbbbbbbbbbbbbbbbbbbbbbbbb"}},
      {"launchId":"bot-mine","state":"joining","kind":"bot","bot":{"botId":"bot_aaaaaaaaaaaaaaaaaaaaaaaaaa"}}
    ]}
    """#.utf8)
    let active = try await client.activeBotLaunches(botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    XCTAssertEqual(active.map(\.launchId), ["bot-mine"])
    XCTAssertTrue(CloudAccountStubProtocol.request?.url?.query?.contains("botId=bot_aaaaaaaaaaaaaaaaaaaaaaaaaa") == true)
  }

  /// Contract: multiple held first messages for one scout stay in send order,
  /// clear individually by id, and stop at the 20-message cap. One that a brain
  /// did not take is held again in its old place, never lost.
  @MainActor
  func testHeldFirstMessagesPreserveOrderAndCap() {
    let store = BotsStore(testingOwner: "user-test")
    let botId = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa"
    XCTAssertTrue(store.holdFirstMessage("First", for: botId, launchId: "launch-1", clientSendId: "send-1"))
    XCTAssertTrue(store.holdFirstMessage("Second", for: botId, launchId: "launch-1", clientSendId: "send-2"))
    XCTAssertEqual(store.heldFirstMessages(for: botId).map(\.text), ["First", "Second"])
    XCTAssertEqual(store.heldFirstMessages(for: botId).map(\.clientSendId), ["send-1", "send-2"])

    // Cancelling or delivering one message leaves the other in place.
    store.clearFirstMessage(for: botId, messageId: "send-1")
    XCTAssertEqual(store.heldFirstMessages(for: botId).map(\.text), ["Second"])

    for index in 3...21 {
      XCTAssertTrue(store.holdFirstMessage("Msg \(index)", for: botId, clientSendId: "send-\(index)"))
    }
    XCTAssertEqual(store.heldFirstMessages(for: botId).count, BotsStore.maxHeldFirstMessagesPerBot)
    XCTAssertFalse(store.holdFirstMessage("Overflow", for: botId, clientSendId: "send-22"))

    let refused = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb"
    XCTAssertTrue(store.noteFirstMessageSent("First", for: refused, clientSendId: "refused-1"))
    store.noteFirstMessageFailure("No computer", for: refused, messageId: "refused-1")
    XCTAssertTrue(store.holdFirstMessage("Second", for: refused, clientSendId: "refused-2"))
    store.holdFailedSentMessages(for: refused)
    XCTAssertTrue(store.holdFirstMessage("First", for: refused, clientSendId: "refused-1"))
    XCTAssertEqual(store.heldFirstMessages(for: refused).map(\.text), ["First", "Second"])
    XCTAssertEqual(store.pendingFirstMessages(for: refused).map(\.text), ["First", "Second"])
  }

  /// Contract: an HTTP 404 on a scout chat queue send only means `.botComputerGone`
  /// when signed in and the computer list was really read without failure.
  @MainActor
  func testBotNoAccessRequiresVerifiedInstanceListRead() throws {
    let live = try JSONDecoder().decode(
      CloudServerInstance.self,
      from: Data(#"{"id":"inst-1","status":"sleeping","metadata":{"ade_machine_key":"mk-scout-1"}}"#.utf8)
    )
    XCTAssertEqual(
      AccountCloudStore.botNoAccessSendOutcome(
        machineKey: "mk-scout-1",
        instances: [],
        signedIn: true,
        listReadFinished: true,
        lastReadFailed: true
      ),
      .routeMissing
    )
    XCTAssertEqual(
      AccountCloudStore.botNoAccessSendOutcome(
        machineKey: "mk-scout-1",
        instances: [],
        signedIn: true,
        listReadFinished: false,
        lastReadFailed: false
      ),
      .routeMissing
    )
    XCTAssertEqual(
      AccountCloudStore.botNoAccessSendOutcome(
        machineKey: "mk-scout-1",
        instances: [],
        signedIn: false,
        listReadFinished: true,
        lastReadFailed: false
      ),
      .routeMissing
    )
    XCTAssertEqual(
      AccountCloudStore.botNoAccessSendOutcome(
        machineKey: "mk-scout-1",
        instances: [live],
        signedIn: true,
        listReadFinished: true,
        lastReadFailed: false
      ),
      .routeMissing
    )
    XCTAssertEqual(
      AccountCloudStore.botNoAccessSendOutcome(
        machineKey: "mk-scout-1",
        instances: [],
        signedIn: true,
        listReadFinished: true,
        lastReadFailed: false
      ),
      .botComputerGone
    )
  }
}

/// The models a resting DAEX Cloud computer saved (`cloudSavedModels.ts`): the
/// same wire form and rules as `cloudSavedModels.test.ts`.
extension CloudAccountRequestTests {
  private static let modelsSavedAt = 1_798_070_400_000.0
  private static let opus = "anthropic/claude-opus-5-6"
  private static let sonnet = "anthropic/claude-sonnet-5-6"
  private static let astra = "openai/gpt-6.3-astra"
  private static let goGlm = "opencode/opencode-go/glm-5.4"
  private static let goKimi = "opencode/opencode-go/kimi-k3"
  private static let zenGpt = "opencode/opencode/gpt-6-luna"
  private static let router = "opencode/openrouter/qwen%2Fqwen4-max"
  /// Models that a key saved in DAEX adds. The phone sends no key with a model, so it never offers them.
  private static let ownKey = "opencode:cred-1:my-gpt"
  private static let ownClaudeKey = "claude:cred-2:claude-opus-5-6"
  private static let everyAsked = #","asked":["claude","cursor","opencode"]"#

  private static func compactModels(savedAt: Double = modelsSavedAt, truncated: Bool = false, asked: String = everyAsked) -> String {
    #"{"v":1,"savedAt":\#(Int(savedAt)),"truncated":\#(truncated)\#(asked),"p":{"claude":[["\#(ownClaudeKey)","Work key Opus","low",{"c":"cred-2"}],"\#(opus)",7],"cursor":[["cursor/auto","Auto",""]],"#
      + #""opencode":{"opencode-go":[["glm-5.4","GLM-5.4","low,max",{"r":"opencode","m":"opencode-go/glm-5.4","later":1}]],"openrouter":[["qwen/qwen4-max","Qwen4 Max",""]],"":[["\#(ownKey)","my-gpt","",{"c":"cred-1"}]]}}}"#
  }

  func testSavedModelsReadTheSameFromTheCompactAndTheWholeCopy() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CloudAccountStubProtocol.self]
    var client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "token")
    client.session = URLSession(configuration: configuration)
    defer { CloudAccountStubProtocol.reset() }
    func read(_ answer: String, since: Double? = nil) async throws -> CloudSavedModelsAnswer {
      CloudAccountStubProtocol.reset()
      CloudAccountStubProtocol.answer = Data(answer.utf8)
      return try await client.savedModels(machineKey: "mk-1", projectKey: "github.com/o/r", since: since)
    }

    let compactAnswer = try await read(#"{"savedAt":\#(Int(Self.modelsSavedAt)),"models":\#(Self.compactModels())}"#)
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.path, "/cloud/mentions/mk-1")
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.query, "project=github.com/o/r&part=models")
    let compact = try XCTUnwrap(compactAnswer.models)
    XCTAssertEqual(compact.savedAt, Self.modelsSavedAt)
    XCTAssertEqual(compact.asked, ["claude", "cursor", "opencode"])
    XCTAssertEqual(compact.models, [
      .init(id: Self.ownClaudeKey, provider: "claude", source: nil, displayName: "Work key Opus", reasoningTiers: ["low"], credentialId: "cred-2"),
      .init(id: Self.opus, provider: "claude", source: nil, displayName: nil, reasoningTiers: nil),
      .init(id: "cursor/auto", provider: "cursor", source: nil, displayName: "Auto", reasoningTiers: []),
      .init(id: Self.ownKey, provider: "opencode", source: nil, displayName: "my-gpt", reasoningTiers: [], credentialId: "cred-1"),
      .init(id: Self.goGlm, provider: "opencode", source: "opencode-go", displayName: "GLM-5.4", reasoningTiers: ["low", "max"]),
      .init(id: Self.router, provider: "opencode", source: "openrouter", displayName: "Qwen4 Max", reasoningTiers: []),
    ])

    func row(_ id: String, _ name: String, _ extra: String = "") -> String {
      #"{"id":"\#(id)","displayName":"\#(name)","runtimeModelId":"r","provider":"p","providerKey":"p","groupKey":"p","isDefault":false,"isAvailable":true\#(extra)}"#
    }
    func group(_ key: String, _ rows: String...) -> String {
      #"{"key":"\#(key)","displayName":"","providers":[{"key":"p","displayName":"","badgeColor":"","modelCount":1,"subsections":[{"key":"all","label":"","models":[\#(rows.joined(separator: ","))]}]}]}"#
    }
    let groups = [
      group("claude", row(Self.ownClaudeKey, "Work key Opus", #","credentialId":"cred-2""#), row(Self.opus, "Claude Opus 5.6")),
      group("cursor", row("cursor/auto", "Auto"), row("cursor/cli-only", "CLI only", #","cursorAvailability":{"cli":true,"sdk":false}"#)),
      group("opencode", row(Self.goGlm, "GLM-5.4", #","reasoningEfforts":[{"effort":"low","description":""},{"effort":"max","description":""}]"#), row(Self.router, "Qwen4 Max"), row(Self.ownKey, "my-gpt", #","credentialId":"cred-1""#)),
    ].joined(separator: ",")
    let wholeAnswer = try await read(
      #"{"snapshot":{"version":1,"savedAt":\#(Int(Self.modelsSavedAt)),"rows":[],"files":{},"models":{"groups":[\#(groups)],"truncated":false\#(Self.everyAsked)}}}"#
    )
    let whole = try XCTUnwrap(wholeAnswer.models, "a server from before part=models")
    XCTAssertEqual(whole.savedAt, compact.savedAt)
    XCTAssertEqual(whole.asked, compact.asked)
    XCTAssertEqual(whole.models.map(\.id), compact.models.map(\.id), "a model that only Cursor's CLI has is left out")
    XCTAssertEqual(whole.models.filter { $0.provider == "opencode" }, compact.models.filter { $0.provider == "opencode" })

    let unchanged = try await read(#"{"unchanged":true,"savedAt":\#(Int(Self.modelsSavedAt))}"#, since: Self.modelsSavedAt)
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.query, "project=github.com/o/r&part=models&since=\(Int(Self.modelsSavedAt))")
    XCTAssertTrue(unchanged.unchanged)
    let none = try await read(#"{"savedAt":1,"models":null}"#, since: 0)
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.query, "project=github.com/o/r&part=models", "0 is no known time")
    XCTAssertNil(none.models)
  }

  func testARestingComputersModelsMergeWithTheCloudList() throws {
    func saved(savedAt: Double = Self.modelsSavedAt, truncated: Bool = false, asked: String = Self.everyAsked) throws -> CloudSavedModelsCompact {
      try JSONDecoder().decode(CloudSavedModelsCompact.self, from: Data(Self.compactModels(savedAt: savedAt, truncated: truncated, asked: asked).utf8))
    }
    func key(_ providers: String, savedAt: Double) throws -> [CloudAccountSignIn] {
      [try JSONDecoder().decode(CloudAccountSignIn.self, from: Data(#"{"id":"k","providers":[\#(providers)],"saved":true,"savedAt":\#(Int(savedAt))}"#.utf8))]
    }
    let listed = [("claude", [Self.opus, Self.sonnet]), ("codex", [Self.astra]), ("opencode", [Self.goGlm, Self.goKimi, Self.zenGpt])]
    let cloud = CloudModelCatalog(version: "1", providers: listed.map { provider, ids in
      CloudCatalogProvider(provider: provider, label: provider, remoteSignIn: "device", defaultModelId: nil, models: ids.map {
        CloudCatalogModel(id: $0, displayName: "cloud \($0)", reasoningTiers: ["low", "high"], defaultReasoningEffort: "high", fast: true, free: nil)
      })
    })

    let own = [Self.opus, Self.astra, Self.goGlm, Self.zenGpt, Self.router, "cursor/auto"]
    let cloudOnly = [Self.opus, Self.sonnet, Self.astra, Self.goGlm, Self.goKimi, Self.zenGpt]
    let cases: [(name: String, saved: CloudSavedModelsCompact?, signIns: [CloudAccountSignIn], current: String, expected: [String])] = [
      ("the computer's rows where it has some, DAEX Cloud's elsewhere, also inside OpenCode", try saved(), [], "", own),
      ("no saved list: DAEX Cloud's", nil, [], "", cloudOnly),
      ("a provider it did not ask: both", try saved(asked: #","asked":["opencode"]"#), [], "", own + [Self.sonnet]),
      ("an older computer, which does not say whom it asked: both", try saved(asked: ""), [], "", own + [Self.sonnet, Self.goKimi]),
      ("a list cut to fit: both", try saved(truncated: true), [], "", own + [Self.sonnet, Self.goKimi]),
      ("a key saved after the list: both, for its provider", try saved(), try key(#""opencode","pi""#, savedAt: Self.modelsSavedAt + 1), "", own + [Self.goKimi]),
      ("a key saved before the list changes nothing", try saved(), try key(#""opencode""#, savedAt: Self.modelsSavedAt - 1), "", own),
      ("a list with no known time: every key is newer", try saved(savedAt: 0), try key(#""claude""#, savedAt: 1), "", own + [Self.sonnet]),
      ("the chat's own model stays", try saved(), [], Self.goKimi, own + [Self.goKimi]),
      ("also with no list at all that has it", nil, [], Self.router, cloudOnly + [Self.router]),
      ("an alias of a listed model is that model", try saved(), [], "claude-opus-5-6", own),
    ]
    for c in cases {
      let merged = workRestingCloudCatalog(
        saved: c.saved, cloud: cloud, signIns: c.signIns, currentModelId: c.current, currentProvider: c.current.hasPrefix("claude") ? "claude" : "opencode"
      )
      XCTAssertEqual(merged.providers.flatMap(\.models).map(\.id).sorted(), c.expected.sorted(), c.name)
      let picker = workModelCatalogGroups(cloudCatalog: merged).flatMap(\.providers).flatMap(\.models).map(\.id)
      XCTAssertEqual(picker.sorted(), c.expected.sorted(), "\(c.name): the picker lists each one")
    }

    let models = workRestingCloudCatalog(saved: try saved(), cloud: cloud, signIns: [], currentModelId: Self.ownClaudeKey, currentProvider: "claude").providers.flatMap(\.models)
    XCTAssertEqual(models.first { $0.id == Self.ownClaudeKey }?.credentialId, "cred-2")
    let opus = try XCTUnwrap(models.first { $0.id == Self.opus })
    XCTAssertEqual(opus.displayName, "cloud \(Self.opus)", "only an id on the wire: DAEX Cloud's own row describes it")
    XCTAssertEqual(opus.reasoningTiers, ["low", "high"])
    let glm = try XCTUnwrap(models.first { $0.id == Self.goGlm })
    XCTAssertEqual(glm.displayName, "GLM-5.4")
    XCTAssertEqual(glm.reasoningTiers, ["low", "max"])
    XCTAssertNil(glm.defaultReasoningEffort, "never a default the computer's model does not take")
    XCTAssertTrue(glm.fast)
  }

  func testSavedModelsLeaveThePhoneWithTheAccount() async throws {
    let file = CloudSavedModelsFile(directory: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory))
    defer { file.removeAll() }
    let models = try JSONDecoder().decode(CloudSavedModelsCompact.self, from: Data(Self.compactModels().utf8))
    let computers = [CloudSavedModelsFile.Computer(key: "mk-1|github.com/o/r|", models: models)]
    file.save(computers, account: "user-a")
    let own = await file.load(account: "user-a")
    XCTAssertEqual(own, computers)
    let other = await file.load(account: "user-b")
    XCTAssertEqual(other, [], "another account never reads them")
    file.removeAll()
    let after = await file.load(account: "user-a")
    XCTAssertEqual(after, [], "a sign-out leaves none")
  }

  private func overviewLanes(_ lanes: String) throws -> [CloudLaneOverview] {
    try JSONDecoder().decode(CloudProjectOverview.self, from: Data(#"{"origin":"github.com/acme/app","lanes":[\#(lanes)],"checkedAt":9}"#.utf8)).lanes
  }

  func testARestingLanesPullRequestsReadFromNewerAndOlderServers() throws {
    let lanes = try overviewLanes(#"""
    {"laneId":"lane-old","branch":"fix/a","prState":"open"},
    {"laneId":"lane-none","prs":[]},
    {"laneId":"lane-1","prState":"open","prs":[
      {"number":41,"title":"Fix wake","state":"open","repoOwner":"acme","repoName":"app","headBranch":"fix/wake","baseBranch":"main",
       "headRepoFullName":"fork/app","updatedAt":1766600000000,
       "chatSessionIds":["chat-1","chat-lead"],"crossLaneChatSessionIds":["chat-lead"],"dismissedChatSessionIds":["chat-2"]},
      {"title":"no number","repoOwner":"acme","repoName":"app"},
      {"number":40,"title":null,"state":null,"repoOwner":"acme","repoName":"app","headBranch":null,"baseBranch":null,"headRepoFullName":null,"updatedAt":null}
    ]}
    """#)
    XCTAssertEqual(lanes.map(\.laneId), ["lane-old", "lane-none", "lane-1"])
    XCTAssertNil(lanes[0].prs, "an older server says nothing about them")
    XCTAssertEqual(lanes[0].prState, "open")
    XCTAssertEqual(lanes[1].prs, [])

    let prs = try XCTUnwrap(lanes[2].prs)
    XCTAssertEqual(prs.map(\.number), [41, 40], "a bad entry drops alone")
    XCTAssertEqual(prs[0].updatedAt, 1_766_600_000_000)
    XCTAssertEqual(prs[0].headRepoFullName, "fork/app")
    XCTAssertEqual(prs[0].chatSessionIds, ["chat-1", "chat-lead"])
    XCTAssertEqual(prs[0].crossLaneChatSessionIds, ["chat-lead"])
    XCTAssertEqual(prs[0].dismissedChatSessionIds, ["chat-2"])
    XCTAssertNil(prs[1].state)
    XCTAssertNil(prs[1].chatSessionIds)

    // Chat 1 opened #41, and the lead of another lane follows it; chat 2
    // unlinked it and chat 3 never had it. #40 has no links: the whole lane's.
    let shown = ["chat-1", "chat-lead", "chat-2", "chat-3"].map { workChatSavedLanePr(prs, sessionId: $0, laneBranch: "fix/wake")?.number }
    XCTAssertEqual(shown, [41, 41, 40, 40])
    XCTAssertNil(workChatSavedLanePr([prs[0]], sessionId: "chat-3", laneBranch: "fix/wake"), "claimed by another chat")
  }

  func testTheSavedPullRequestFillsAnEmptyHeaderAndGitHubsNewerAnswerStays() throws {
    let saved = try XCTUnwrap(try overviewLanes(#"{"laneId":"lane-1","prs":[{"number":40,"state":null,"repoOwner":"acme","repoName":"app","updatedAt":null}]}"#).first?.prs?.first)
    let tag = try XCTUnwrap(workChatResolveLanePr(
      lane: nil, pullRequests: [], remoteSummary: nil, githubPrs: [],
      saved: WorkSavedLanePrs(prs: [saved], laneBranch: nil, sessionId: "chat-1")
    ).tag)
    XCTAssertEqual(tag.githubUrl, "https://github.com/acme/app/pull/40")
    XCTAssertEqual(tag.state, "open")
    XCTAssertNil(tag.prId, "no row on this phone: it opens by its address")

    func pull(state: String, draft: Bool = false, merged: Bool = false) -> GitHubDirectPull {
      GitHubDirectPull(
        number: 40, title: "Fix wake", state: state, draft: draft, merged: merged, author: nil, authorAvatarUrl: nil,
        headRef: "fix/wake", headSha: "", baseRef: "main", labels: [], createdAt: nil, updatedAt: "2026-12-24T18:00:00Z", htmlUrl: nil
      )
    }
    XCTAssertEqual(workChatLanePrTag(tag, updatedFrom: pull(state: "open", draft: true)).state, "draft")
    XCTAssertEqual(workChatLanePrTag(tag, updatedFrom: pull(state: "closed", draft: true)).state, "closed")
    let merged = workChatLanePrTag(tag, updatedFrom: pull(state: "closed", merged: true))
    XCTAssertEqual(merged.state, "merged")
    XCTAssertEqual(merged.title, "Fix wake")

    let open = workChatLanePrTag(tag, updatedFrom: pull(state: "open"))
    XCTAssertTrue(workChatPrTagIsNewer(open, than: tag))
    XCTAssertTrue(workChatPrTagIsNewer(merged, than: open), "a merge is final")
    XCTAssertFalse(workChatPrTagIsNewer(open, than: merged), "the account heard of the merge")
    var other = tag
    other.githubUrl = "https://github.com/acme/app/pull/41"
    XCTAssertFalse(workChatPrTagIsNewer(merged, than: other), "another pull request takes the header")
    XCTAssertEqual(workChatRestingPrTag(shown: open, next: tag), open, "an older saved row does not come back")
    XCTAssertEqual(workChatRestingPrTag(shown: open, next: other), other)
    XCTAssertNil(workChatRestingPrTag(shown: open, next: nil))
  }

  func testARestingChatShowsItsSavedPullRequestAndNotAnotherOneOnTheBranch() throws {
    let lane = LaneSummary(
      id: "lane-1", name: "Wake", description: nil, laneType: "worktree", baseRef: "main", branchRef: "refs/heads/fix/wake",
      worktreePath: "", attachedRootPath: nil, isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil, icon: nil, tags: [], folder: nil, createdAt: "", archivedAt: nil
    )
    func listed(_ number: Int) -> GitHubPrListItem {
      GitHubPrListItem(
        id: "node-\(number)", scope: "repo", repoOwner: "Acme", repoName: "app", githubPrNumber: number,
        githubUrl: "https://github.com/Acme/app/pull/\(number)", title: "Listed \(number)", state: "open", isDraft: false,
        baseBranch: "main", headBranch: "fix/wake", author: nil, createdAt: "", updatedAt: "2026-12-24T18:00:00Z",
        linkedPrId: nil, linkedGroupId: nil, linkedLaneId: nil, linkedLaneName: nil, adeKind: nil, workflowDisplayState: nil,
        cleanupState: nil, labels: [], isBot: false, commentCount: 0
      )
    }
    func saved(_ prs: String, chat: String) throws -> WorkSavedLanePrs {
      let row = try XCTUnwrap(try overviewLanes(#"{"laneId":"lane-1","branch":"fix/wake","prs":[\#(prs)]}"#).first)
      return WorkSavedLanePrs(prs: try XCTUnwrap(row.prs), laneBranch: row.branch, sessionId: chat)
    }
    func number(_ githubPrs: [GitHubPrListItem], _ saved: WorkSavedLanePrs?) -> Int? {
      workChatResolveLanePr(lane: lane, pullRequests: [], remoteSummary: nil, githubPrs: githubPrs, saved: saved).tag?.githubPrNumber
    }

    // #41 is chat 1's; chat 2 unlinked it. #77 used the same branch name.
    let linked = #"{"number":41,"title":"Fix wake","state":"closed","repoOwner":"acme","repoName":"app","headBranch":"fix/wake","chatSessionIds":["chat-1"],"dismissedChatSessionIds":["chat-2"]}"#
    XCTAssertEqual(number([listed(77)], nil), 77, "awake, the live list decides")
    XCTAssertEqual(number([listed(77)], try saved(linked, chat: "chat-1")), 41)
    XCTAssertEqual(number([listed(77), listed(41)], try saved(linked, chat: "chat-1")), 41)
    for chat in ["chat-2", "chat-3"] {
      let hidden = try saved(linked, chat: chat)
      XCTAssertNil(number([listed(41)], hidden), "\(chat): unlinked, or another chat's")
      XCTAssertTrue(hidden.hides(address: "https://github.com/acme/app/pull/41"), "one already on screen goes too")
    }
    XCTAssertFalse(try saved(linked, chat: "chat-1").hides(address: "https://github.com/acme/app/pull/41"))

    // The lane moved from fix/old to fix/wake, and nothing links #30 or #31.
    let old = #"{"number":30,"state":"open","repoOwner":"acme","repoName":"app","headBranch":"fix/old"}"#
    let current = #"{"number":31,"state":"merged","repoOwner":"acme","repoName":"app","headBranch":"fix/wake"}"#
    let indexOnly = #"{"number":29,"repoOwner":"acme","repoName":"app"}"#
    XCTAssertEqual(number([], try saved("\(old),\(current)", chat: "chat-1")), 31)
    XCTAssertNil(number([], try saved(old, chat: "chat-1")))
    XCTAssertEqual(number([], try saved("\(old),\(indexOnly)", chat: "chat-1")), 29, "the lane index knows no branch")
    let oldLinked = #"{"number":30,"state":"open","repoOwner":"acme","repoName":"app","headBranch":"fix/old","chatSessionIds":["chat-1"]}"#
    XCTAssertEqual(number([], try saved(oldLinked, chat: "chat-1")), 30, "a link outlives the branch")
  }

  @MainActor func testARestingPullRequestIsReadFromGitHubOnceAMinute() async throws {
    let client = GitHubDirectClient()
    let repo = try XCTUnwrap(GitHubDirectRepoRef(owner: "acme", name: "app"))
    // The title says which GitHub answer the client gave back.
    func onGitHub(_ title: String) {
      client.preview = GitHubDirectPreviewAnswers(
        error: nil,
        pulls: [40, 41].map { GitHubDirectPull(
          number: $0, title: title, state: "open", draft: false, merged: false, author: nil, authorAvatarUrl: nil,
          headRef: "fix/wake", headSha: "", baseRef: "main", labels: [], createdAt: nil, updatedAt: nil, htmlUrl: nil
        ) },
        checks: GitHubDirectChecks(runs: [], statuses: [], combinedState: nil), reviews: [], comments: []
      )
    }
    func title(_ number: Int = 40, force: Bool = false, after seconds: TimeInterval) async throws -> String {
      try await client.restingPull(repo, number: number, force: force, now: Date(timeIntervalSince1970: seconds)).get().pull.title
    }

    onGitHub("first")
    var answer = try await title(after: 0)
    XCTAssertEqual(answer, "first")
    onGitHub("second")
    answer = try await title(after: 59)
    XCTAssertEqual(answer, "first", "no second read")
    answer = try await title(41, after: 59)
    XCTAssertEqual(answer, "second", "another pull request has its own minute")
    answer = try await title(force: true, after: 59)
    XCTAssertEqual(answer, "second", "the person asked")
    onGitHub("third")
    answer = try await title(after: 118)
    XCTAssertEqual(answer, "second", "a forced read starts the minute again")
    answer = try await title(after: 119)
    XCTAssertEqual(answer, "third")
    onGitHub("fourth")
    client.clear()
    answer = try await title(after: 120)
    XCTAssertEqual(answer, "fourth", "a new sign-in reads for itself")
  }

  @MainActor func testALiveCICardRestsWithItsComputerOrAfterSixHours() throws {
    func card(_ json: String) throws -> WorkAdeCardModel {
      makeWorkAdeCardModel(from: try JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(json.utf8)))
    }
    let live = try card(#"{"cardId":"pr-ci:1","variant":"pr_ci","state":"live","title":"CI is running","subtitle":"PR #490 · build","metrics":[{"label":"passed","value":"3","tone":"success"},{"label":"failed","value":"1","tone":"warning"}],"rows":[{"icon":"fail","text":"lint","tone":"warning"}],"progress":{"passed":3,"failed":1,"running":2,"queued":0},"fallbackText":"PR #490 ci is running."}"#)
    let ended = try card(#"{"cardId":"pr-ci:2","variant":"pr_ci","state":"terminal","title":"CI passed"}"#)
    let review = try card(#"{"cardId":"pr-review:1","variant":"pr_review","state":"live","title":"Review"}"#)

    let cards = buildWorkAdeCards(from: [
      WorkChatEnvelope(sessionId: "chat-1", timestamp: "2026-12-24T08:00:00.000Z", sequence: 1, event: .adeCard(live)),
      WorkChatEnvelope(sessionId: "chat-1", timestamp: "2026-12-24T12:00:00.000Z", sequence: 2, event: .adeCard(live)),
    ])
    let shown = try XCTUnwrap(cards.first)
    XCTAssertEqual(cards.count, 1)
    XCTAssertEqual(shown.timestamp, "2026-12-24T08:00:00.000Z", "the card stays where it entered the chat")

    let updatedAt = try XCTUnwrap(workParsedDate("2026-12-24T12:00:00.000Z"))
    let soon = updatedAt.addingTimeInterval(5 * 3600)
    let late = updatedAt.addingTimeInterval(6 * 3600 + 1)
    XCTAssertFalse(workAdeCardIsAtRest(shown, computerAtRest: false, now: soon), "awake, and updated less than 6 hours ago")
    XCTAssertTrue(workAdeCardIsAtRest(shown, computerAtRest: true, now: soon))
    XCTAssertTrue(workAdeCardIsAtRest(shown, computerAtRest: false, now: late))
    XCTAssertFalse(workAdeCardIsAtRest(ended, computerAtRest: true, now: late), "a result stays a result")
    XCTAssertFalse(workAdeCardIsAtRest(review, computerAtRest: true, now: late))

    let resting = workRestingCiCard(shown, now: soon)
    XCTAssertEqual(resting.title, "CI was running")
    XCTAssertTrue(resting.fallbackText.hasPrefix("CI was running · PR #490 · last update "), resting.fallbackText)
    XCTAssertEqual(Set(resting.metrics.map(\.tone)), [.neutral])
    XCTAssertTrue(resting.rows.isEmpty)
    XCTAssertNil(resting.progress)

    XCTAssertNotEqual(WorkAdeCardView(card: shown), WorkAdeCardView(card: shown, isAtRest: true))
    XCTAssertEqual(WorkAdeCardView(card: shown, isAtRest: true), WorkAdeCardView(card: shown, isAtRest: true))

    // The transcript keeps a row until its revision changes.
    let row = WorkTimelineRenderEntry(
      id: "row", sourceEntryId: "row", timestamp: shown.timestamp,
      payload: .entry(WorkTimelineEntry(id: "row", timestamp: shown.timestamp, rank: 0, payload: .adeCard(ended)))
    )
    let liveRow = WorkTimelineRenderEntry(
      id: "row", sourceEntryId: "row", timestamp: shown.timestamp,
      payload: .entry(WorkTimelineEntry(id: "row", timestamp: shown.timestamp, rank: 0, payload: .adeCard(shown)))
    )
    func revision(_ entry: WorkTimelineRenderEntry, atRest: Bool) -> Int {
      workChatTranscriptRowRevision(entry, base: 7, inputs: WorkChatTranscriptRowInputs(
        isStreamingTurn: false, liveTurnEntryIds: [], viewportHeightBucket: 0, cloudComputerAtRest: atRest
      ))
    }
    XCTAssertNotEqual(revision(liveRow, atRest: true), 7)
    XCTAssertEqual(revision(row, atRest: true), 7, "no other row is drawn again")

    // An open chat wakes once, at the moment the card rests, and then no more.
    let restsAt = try XCTUnwrap(workNextCiCardRest(in: [row, liveRow], computerAtRest: false, now: soon))
    XCTAssertEqual(restsAt, updatedAt.addingTimeInterval(6 * 3600))
    XCTAssertTrue(workAdeCardIsAtRest(shown, computerAtRest: false, now: restsAt))
    XCTAssertNil(workNextCiCardRest(in: [row, liveRow], computerAtRest: false, now: restsAt))
    XCTAssertNil(workNextCiCardRest(in: [row, liveRow], computerAtRest: true, now: soon))
    XCTAssertNil(workNextCiCardRest(in: [row], computerAtRest: false, now: soon))
  }
}
