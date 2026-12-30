import XCTest
@testable import ADE

/// The phone's side of DAEX Cloud's sizes: what it lists and asks for, which
/// computers a size can take, and when an unused one is deleted. A mistake here
/// starts a computer at another price, or says its files are safe when they aren't.
final class CloudSizesTests: XCTestCase {
  // MARK: The catalog

  /// The server's rows (`CLOUD_SIZES`), out of order, with all eight steps offered.
  private static let rows: [(id: String, type: String, cpu: Int, memory: Int, milli: Int, tier: String?, disk: Int, offered: Bool)] = [
    ("vm-8x32", "vm", 8, 32, 8000, nil, 80, true),
    ("c-2x4", "default", 2, 4, 0, "small", 12, true),
    ("vm-4x8", "vm", 4, 8, 2500, "large", 48, true),
    ("c-4x32", "default", 4, 32, 2900, nil, 60, true),
    ("vm-2x8", "vm", 2, 8, 2000, nil, 40, true),
    ("c-4x8", "default", 4, 8, 1000, "medium", 20, true),
    ("vm-4x16", "vm", 4, 16, 4000, "xlarge", 60, true),
    ("c-4x16", "default", 4, 16, 1650, nil, 40, true),
    ("vm-2x4", "vm", 2, 4, 1250, nil, 48, false),
    ("vm-4x32", "vm", 4, 32, 7250, nil, 60, false),
  ]

  private static func catalog(_ sizes: [String]) throws -> CloudPhoneAccount.Catalog {
    let plan = #"{"includedMilli":5000}"#
    let json = #"{"plans":{"free":\#(plan),"paid":\#(plan)},"sizes":[\#(sizes.joined(separator: ","))]}"#
    return try JSONDecoder().decode(CloudPhoneAccount.Catalog.self, from: Data(json.utf8))
  }

  private static func today() throws -> [CloudPhoneTier] {
    cloudAllSizes(try catalog(rows.map { row in
      #"{"id":"\#(row.id)","type":"\#(row.type)","cpu":\#(row.cpu),"memoryGb":\#(row.memory),"multiplierMilli":\#(row.milli),"adMultiplierMilli":\#(row.milli / 2),"tier":\#(row.tier.map { "\"\($0)\"" } ?? "null"),"label":"\#(row.tier ?? row.id)","diskMaxGb":\#(row.disk),"offered":\#(row.offered)}"#
    }))
  }

  func testSizesAreGroupedByKindAndOnlyOfferedOnesArePicked() throws {
    let all = try Self.today()
    let offered = all.filter(\.offered)
    XCTAssertEqual(offered.filter { $0.kind == .standard }.map(\.id), ["small", "medium", "c-4x16", "c-4x32"])
    XCTAssertEqual(offered.filter { $0.kind == .full }.map(\.id), ["vm-2x8", "large", "xlarge", "vm-8x32"])

    // A computer on a size that isn't offered still has its own shape and prices, and its picker keeps it.
    let old = try XCTUnwrap(cloudPhoneTier(type: "vm", cpu: 4, memoryGb: 32, in: all))
    XCTAssertEqual([old.multiplierMilli, old.adMultiplierMilli, old.diskMaxGb.map { Int($0) }], [7250, 3625, 60])
    XCTAssertTrue(cloudPickerSizes(all, keeping: old.id).contains(old))
    XCTAssertFalse(cloudPickerSizes(all, keeping: "small").contains(old))
  }

  /// Older servers: rows with no `id` or `offered`, then rows with no `tier` either.
  func testAnOlderServersCatalogStillListsTheFourTiers() throws {
    let tiers = ["small", "medium", "large", "xlarge"]
    for withTier in [true, false] {
      let sizes = cloudPhoneTiers(try Self.catalog(Self.rows.map { row in
        let tier = withTier ? row.tier.map { #","tier":"\#($0)""# } ?? "" : ""
        return #"{"type":"\#(row.type)","cpu":\#(row.cpu),"memoryGb":\#(row.memory),"multiplierMilli":\#(row.milli)\#(tier)}"#
      }))
      XCTAssertEqual(sizes.map(\.id), tiers, "with tiers: \(withTier)")
      XCTAssertEqual(cloudSizeFields("medium", in: sizes), ["sizeId": "medium"], "an old server is asked by tier alone")
    }
  }

  func testARequestNamesTheExactSize() throws {
    let all = try Self.today()
    XCTAssertEqual(cloudSizeFields("large", in: all), ["sizeId": "large", "shapeId": "vm-4x8"])
    XCTAssertEqual(cloudSizeFields("c-4x32", in: all), ["shapeId": "c-4x32"], "a resize or a move never ends at another size")
    XCTAssertEqual(cloudSizeFields("c-4x32", in: all, orNearest: true), ["sizeId": "medium", "shapeId": "c-4x32"])
    XCTAssertEqual(cloudSizeFields("vm-2x8", in: all, orNearest: true), ["sizeId": "large", "shapeId": "vm-2x8"])
    XCTAssertEqual(cloudSizeFields(nil, in: all, orNearest: true), [:])
    // Reading one back: the shape wins over the nearest tier beside it.
    XCTAssertEqual(cloudSizeKey(shapeId: "c-4x16", sizeId: "medium"), "c-4x16")
    XCTAssertEqual(cloudSizeKey(shapeId: "vm-4x8", sizeId: nil), "large")
    XCTAssertEqual(cloudSizeKey(shapeId: nil, sizeId: "mac"), "mac")
  }

  /// A size the server adds later, with an id this app can't read, is asked for by that id: never left out, which starts the default size.
  func testASizeWithAnUnfamiliarIdIsStillAskedForByItsId() throws {
    let all = cloudAllSizes(try Self.catalog([
      #"{"id":"c-4x12.5","type":"default","cpu":4,"memoryGb":12.5,"multiplierMilli":1300,"tier":null,"offered":true}"#,
      #"{"id":"gpu-8x64","type":"vm","cpu":8,"memoryGb":64,"multiplierMilli":9000,"tier":null,"offered":true}"#,
    ]))
    XCTAssertEqual(cloudSizeFields("c-4x12.5", in: all), ["shapeId": "c-4x12.5"])
    XCTAssertEqual(cloudSizeFields("c-4x12.5", in: all, orNearest: true), ["sizeId": "medium", "shapeId": "c-4x12.5"])
    XCTAssertEqual(cloudSizeFields("gpu-8x64", in: all, orNearest: true), ["sizeId": "xlarge", "shapeId": "gpu-8x64"])
    XCTAssertEqual(cloudSizeFields("mac", in: all, orNearest: true), [:])
    XCTAssertEqual(cloudSizeKey(shapeId: "gpu-8x64", sizeId: "xlarge"), "gpu-8x64", "not the nearest tier beside it")
  }

  /// Standard → Full → Standard comes back to the size it left: Small is free, and the nearest size to Large is not.
  func testChangingTheKindAndBackKeepsTheSize() throws {
    let all = try Self.today()
    func roundTrip(_ start: String, in sizes: [CloudPhoneTier]) throws -> (away: String?, back: String?) {
      var memory = CloudSizeMemory()
      let from = try XCTUnwrap(all.first { $0.id == start })
      let away = memory.size(in: from.kind == .full ? .standard : .full, from: from, of: sizes)
      let back = memory.size(in: from.kind, from: away, of: cloudPickerSizes(all, keeping: away?.id, memory: memory).filter { size in
        size.id == start || sizes.contains(size)
      })
      return (away?.id, back?.id)
    }
    // The two steps a kind has today, then all four, then a computer on a size that isn't offered.
    let tiers = all.filter(\.isTier)
    for (start, away) in [("small", "large"), ("medium", "large"), ("large", "medium"), ("xlarge", "medium")] {
      let trip = try roundTrip(start, in: tiers)
      XCTAssertEqual([trip.away, trip.back], [away, start])
    }
    for start in ["small", "c-4x32", "vm-2x8", "vm-8x32", "vm-4x32"] {
      XCTAssertEqual(try roundTrip(start, in: all.filter(\.offered)).back, start)
    }

    // Stepped on in the other kind: each kind comes back to its own last size.
    var memory = CloudSizeMemory()
    let small = all.first { $0.id == "small" }, xlarge = all.first { $0.id == "xlarge" }
    _ = memory.size(in: .full, from: small, of: tiers)
    XCTAssertEqual(memory.size(in: .standard, from: xlarge, of: tiers)?.id, "small")
    XCTAssertEqual(memory.size(in: .full, from: small, of: tiers)?.id, "xlarge")
  }

  /// A move deletes the old computer. The request leaves out the size it has now
  /// when that has no tier, so the computer itself says; when nothing does, it isn't called a restart.
  func testAMoveIsNeverTakenForARestart() {
    XCTAssertEqual(cloudSizeChange(to: .standard, computerType: "vm", fromKey: nil), .move)
    XCTAssertEqual(cloudSizeChange(to: .full, computerType: "default", fromKey: nil), .move)
    XCTAssertEqual(cloudSizeChange(to: .standard, computerType: "default", fromKey: nil), .restart)
    XCTAssertEqual(cloudSizeChange(to: .standard, computerType: "vm", fromKey: "small"), .move, "the computer wins over the request")
    XCTAssertEqual(cloudSizeChange(to: .standard, computerType: nil, fromKey: "xlarge"), .move)
    XCTAssertEqual(cloudSizeChange(to: .full, computerType: "", fromKey: "vm-8x32"), .restart)
    XCTAssertNil(cloudSizeChange(to: .standard, computerType: nil, fromKey: nil))
    XCTAssertNil(cloudSizeChange(to: nil, computerType: "vm", fromKey: nil))
  }

  /// A Cloud Mac is no Standard computer: read as one, a size change would stop its work and try to resize or delete it.
  func testAMacIsNeverChangedAsALinuxComputer() throws {
    XCTAssertEqual(["vm", "default", "box"].map(cloudSizeKind(computerType:)), [.full, .standard, .standard])
    let sizes = try Self.today()
    XCTAssertEqual(cloudPhoneTier(type: "box", cpu: 4, memoryGb: 8, in: sizes)?.id, "medium")
    for type in ["mac", "performance"] {
      XCTAssertNil(cloudSizeKind(computerType: type))
      XCTAssertNil(cloudPhoneTier(type: type, cpu: 4, memoryGb: 8, in: sizes), "\(type): a Linux size would give it that size's price and changes")
      for to in CloudSizeKind.allCases {
        XCTAssertNil(cloudSizeChange(to: to, computerType: type, fromKey: "medium"), "\(type): the size a request names doesn't make it Linux")
      }
    }
  }

  // MARK: The disk

  func testAComputerKeepsADiskBiggerThanTheSizesMaximum() throws {
    let all = try Self.today()
    func holds(_ key: String, _ diskGb: Double, _ from: String) throws -> Bool {
      cloudSizeHoldsDisk(try XCTUnwrap(all.first { $0.id == key }), diskGb: diskGb, from: cloudShape(ofId: from))
    }
    XCTAssertTrue(try holds("medium", 20, "c-2x4"))
    XCTAssertTrue(try holds("medium", 40, "c-2x4"), "same kind, no less memory: its disk stays")
    XCTAssertTrue(try holds("c-4x16", 60, "c-4x16"))
    XCTAssertFalse(try holds("small", 20, "c-4x8"), "less memory")
    XCTAssertFalse(try holds("medium", 40, "vm-2x4"), "the other kind")
    XCTAssertTrue(try holds("xlarge", 100, "vm-4x32"), "the old 4 CPU, 32 GB computer keeps it at X-Large")
    XCTAssertFalse(try holds("large", 100, "vm-4x32"))

    // Only a resize is refused here: a move copies the files, and the server checks they fit.
    let medium = try XCTUnwrap(all.first { $0.id == "medium" })
    let small = try XCTUnwrap(all.first { $0.id == "small" })
    func refusal(_ size: CloudPhoneTier, _ change: CloudSizeChange, diskGb: Double, from: CloudComputerShape?) -> String? {
      cloudSizeDiskRefusal(size, change: change, diskGb: diskGb, from: from)
    }
    XCTAssertNotNil(refusal(small, .restart, diskGb: 20, from: cloudShape(ofId: "c-4x8")))
    XCTAssertNil(refusal(small, .move, diskGb: 40, from: cloudShape(ofId: "vm-4x8")))
    // The computer's row said no kind: the change was told by the request's size.
    let unsaid = CloudComputerShape(type: nil, cpu: 4, memoryGb: 8)
    XCTAssertNil(refusal(small, .move, diskGb: 40, from: unsaid))
    XCTAssertNil(refusal(medium, .restart, diskGb: 40, from: unsaid), "same kind, no less memory: its disk stays")
    XCTAssertNotNil(refusal(small, .restart, diskGb: 40, from: unsaid))
  }

  func testABiggerDiskIsDeletedAfterFewerUnusedDays() {
    let cases: [(free: Bool, from: Double, to: Int, before: Int, after: Int)] = [
      (false, 12, 20, 10, 10), (false, 20, 30, 10, 4), (false, 30, 40, 4, 4), (false, 30, 50, 4, 2), (false, 10, 60, 10, 2),
      (true, 20, 30, 3, 3), (true, 20, 50, 3, 2),
    ]
    for c in cases {
      XCTAssertEqual(cloudIdleCleanupDays(freePlan: c.free, diskGb: c.from), c.before, "\(c)")
      XCTAssertEqual(cloudIdleCleanupDays(freePlan: c.free, diskGb: Double(c.to)), c.after, "\(c)")
      // The grow is warned about exactly when the days get fewer.
      XCTAssertEqual(cloudIdleDaysAfterGrowSentence(freePlan: c.free, fromGb: c.from, toGb: c.to) != nil, c.after < c.before, "\(c)")
    }
  }

  // MARK: Launches and moves

  func testALaunchMovedUpTo16GbReadsAsItsRealSize() throws {
    let json = #"{"launchId":"l1","state":"making","sizeId":"medium","shapeId":"c-4x16","autoSize":null,"autoSizeShape":{"shapeId":"c-4x16","note":"Setup needed more than 8 GB."}}"#
    let record = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(json.utf8))
    XCTAssertEqual(record.sizeKey, "c-4x16")
    XCTAssertEqual(record.autoSizeNote, "Setup needed more than 8 GB.")
    XCTAssertEqual(cloudSizeLabel(key: record.sizeKey, in: []), "Standard 4 CPU, 16 GB")
  }

  /// A failed move opens the new computer, and tells the agent that asked there is nothing to
  /// retry, only when the server kept it; neither before the server settled which computer stays.
  func testAFailedMoveNamesTheComputerItKeptOnceTheServerSettles() throws {
    func move(_ state: String, deleted: String, step: String = "done", target: String = #""new""#) throws -> CloudServerMove {
      let json = #"{"moveId":"m1","sourceInstanceId":"old","targetInstanceId":\#(target),"to":"full","state":"\#(state)","step":"\#(step)","error":"The copy stopped.","sourceDeleted":\#(deleted)}"#
      return try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8))
    }
    let kept = try move("failed", deleted: "true")
    XCTAssertEqual(kept.keptTargetId, "new")
    XCTAssertEqual(CloudTierRequestEnd(kept)?.fields as NSDictionary?, ["outcome": "failed", "error": "The copy stopped.", "keptTarget": true])

    for other in [try move("failed", deleted: "false"), try move("failed", deleted: "null"), try move("failed", deleted: "true", target: "null")] {
      XCTAssertNil(other.keptTargetId)
      XCTAssertEqual(CloudTierRequestEnd(other)?.fields as NSDictionary?, ["outcome": "failed", "error": "The copy stopped."])
    }
    XCTAssertEqual(CloudTierRequestEnd(try move("done", deleted: "true"))?.fields as NSDictionary?, ["outcome": "online"])
    XCTAssertEqual(CloudTierRequestEnd(try move("cancelled", deleted: "null"))?.fields as NSDictionary?, ["outcome": "cancelled"])

    let undoing = try move("failed", deleted: "true", step: "undo")
    XCTAssertNil(undoing.keptTargetId)
    XCTAssertNil(CloudTierRequestEnd(undoing), "nothing to tell while the server still undoes it")
    XCTAssertNil(CloudTierRequestEnd(try move("copying", deleted: "null", step: "copy")))
  }

  /// The server's reason reaches the phone's card: one that asks for a purchase breaks App Store 3.1.1.
  func testAFailedMoveNeverAsksForAPurchase() throws {
    func reason(_ error: String, message: String) throws -> String? {
      let json = #"{"moveId":"m1","sourceInstanceId":"old","to":"full","state":"failed","step":"done","error":"\#(error)","message":"\#(message)"}"#
      return CloudTierRequestEnd(try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8)))?.error
    }
    XCTAssertEqual(try reason("No full computer is free. Upgrade to Pro to skip the line.", message: ""), "No full computer is free.")
    XCTAssertEqual(try reason("Add a card to keep going.", message: "The move stopped."), "The move stopped.")
    XCTAssertNil(try reason("Add a card to keep going.", message: "Pick a bigger plan first."))
  }

  /// A locked phone suspends the app past the whole wait: a restart that worked meanwhile was told to
  /// the agent as failed.
  @MainActor
  func testARestartThatEndedWhileThePhoneSleptIsNotFailed() async throws {
    let large = try XCTUnwrap(Self.today().first { $0.id == "large" })
    func box(_ status: String, memory: Int) throws -> CloudServerInstance {
      try JSONDecoder().decode(CloudServerInstance.self, from: Data(#"{"id":"box","status":"\#(status)","type":"vm","resources":{"cpu":4,"memory":\#(memory),"disk":20}}"#.utf8))
    }
    func outcome(_ reads: [CloudServerInstance?]) async -> String {
      var clock = Date(timeIntervalSince1970: 0)
      var left = reads
      return await cloudWaitForSize(large, wasAwake: true, now: { clock }, pause: { clock += 11 * 60 }, read: { left.isEmpty ? nil : left.removeFirst() }).outcome
    }
    let before = try box("restarting", memory: 16), after = try box("running", memory: 8)
    let slept = await outcome([before, after])
    XCTAssertEqual(slept, "online")
    let restedAgain = await outcome([before, try box("sleeping", memory: 8)])
    XCTAssertEqual(restedAgain, "online", "an unused computer sleeps after a few minutes")
    let unlocked = await outcome([before, nil, nil, after])
    XCTAssertEqual(unlocked, "online", "a read that couldn't connect says nothing about the computer")
    let stuck = await outcome([before, before])
    XCTAssertEqual(stuck, "failed")
    let offline = await outcome([before])
    XCTAssertEqual(offline, "failed", "it ends without an answer too")
  }

  // MARK: Deleting

  /// A scout's computer holds no lane. Deleted on its own, everything saved only there is gone, so the
  /// phone offers it only once the scouts were read and none lives there.
  @MainActor
  func testAComputerThatMayBeAScoutsIsNeverDeletedOnItsOwn() async throws {
    func machine(_ botId: String) throws -> CloudPhoneMachine {
      let json = #"{"id":"box","status":"running","type":"default","resources":{"cpu":2,"memory":4,"disk":12},"botId":\#(botId)}"#
      return try XCTUnwrap(cloudPhoneMachine(from: JSONDecoder().decode(CloudServerInstance.self, from: Data(json.utf8))))
    }
    func mayDelete(_ machine: CloudPhoneMachine, _ store: BotsStore) -> Bool {
      store.surelyNoScout(instanceId: machine.instanceId, machineKey: machine.machineKey, botId: machine.botId)
    }
    let scouts = try machine(#""bot_aaaaaaaaaaaaaaaaaaaaaaaaaa""#), nobodys = try machine("null")
    XCTAssertTrue(scouts.noLane && nobodys.noLane)

    let unread = BotsStore(testingOwner: "owner")
    XCTAssertFalse(mayDelete(nobodys, unread))
    // The tests have no sign-in, so the read fails.
    await unread.reload()
    XCTAssertNotNil(unread.lastError)
    XCTAssertFalse(unread.loaded)
    XCTAssertFalse(mayDelete(nobodys, unread), "an unread list has no scouts in it, whoever lives there")

    let read = BotsStore(testingOwner: "owner")
    read.loadFixtureRows([])
    XCTAssertTrue(mayDelete(nobodys, read))
    XCTAssertFalse(mayDelete(scouts, read), "the server says it is a scout's, before its scout is read")
  }

  // MARK: Where the answer goes

  /// The end of a move is told to the asking chat on the new computer: the old one is deleted, so an
  /// answer sent there never arrives and the agent waits for it.
  func testSessionActionsSurviveParentTurnWithoutBecomingAnswerableQuestions() {
    func request(_ id: String, _ metadata: String, _ sequence: Int) -> WorkChatEnvelope {
      let detail = #"{"request":{"kind":"structured_question","blocking":true,"questions":[],"providerMetadata":\#(metadata)}}"#
      return WorkChatEnvelope(
        sessionId: "parent", timestamp: "", sequence: sequence,
        event: .approvalRequest(description: id, detail: detail, itemId: id, turnId: "t")
      )
    }
    let events = [
      request("open", #"{"cliWaitSessionId":"child"}"#, 1),
      request("launch", #"{"cliWaitSessionId":"launch","cloudLaunchSignIn":{"launchId":"launch","instanceId":"box","machineKey":null,"laneName":null,"signIn":{"provider":"codex","kind":"device","jobId":"job"}}}"#, 2),
      request("hold", #"{"cliCard":{"cardId":"handoff","variant":"tool_handoff","toolHold":{"kind":"ios","holdId":"h","phase":"waiting"}}}"#, 3),
      request("size", #"{"cliCard":{"cardId":"cloud-tier-request:r","variant":"cloud_tier_request","rows":[{"key":"tier_request_size","text":"Large","detail":"large"},{"key":"tier_request_computer","text":"Computer","detail":"box"}]}}"#, 4),
      WorkChatEnvelope(
        sessionId: "parent", timestamp: "", sequence: 5,
        event: .done(status: "completed", summary: "", usage: nil, turnId: "t", model: nil, modelId: nil)
      ),
    ]
    let items = derivePendingWorkInputs(from: events)
    guard items.count == 4,
          case .sessionCard(_, _, .openSession("child")) = items[0],
          case .sessionCard(_, _, .signIn(let launch)) = items[1],
          case .sessionCard(_, _, .display(let hold)) = items[2],
          case .sessionCard(_, _, .display(let size)) = items[3] else {
      return XCTFail("Session actions must keep their own destination and never submit a generic answer")
    }
    XCTAssertEqual(launch.instanceId, "box")
    XCTAssertEqual(launch.signIn.jobId, "job")
    XCTAssertEqual(hold.toolHold?.holdId, "h")
    XCTAssertEqual(WorkCloudTierRequestFacts(size)?.requestId, "r")
    XCTAssertFalse(workChatComposerBlocksFreeformInput(items))
    let next = derivePendingWorkInputs(from: events + [
      WorkChatEnvelope(
        sessionId: "parent", timestamp: "", sequence: 6,
        event: .pendingInputResolved(itemId: "open", resolution: "accepted", turnId: "t")
      ),
      WorkChatEnvelope(
        sessionId: "parent", timestamp: "", sequence: 7,
        event: .approvalRequest(description: "Proceed?", detail: nil, itemId: "approval", turnId: "next")
      ),
    ])
    XCTAssertEqual(next.map(\.itemId), ["launch", "hold", "size", "approval"])
    XCTAssertTrue(workChatComposerBlocksFreeformInput(next))
  }

  func testTheAskingChatIsToldOnTheComputerItMovedTo() throws {
    func chat(_ key: String, project: String = "p1") -> CloudTierRequestChat {
      CloudTierRequestChat(machineKey: key, projectId: project, rootPath: project.isEmpty ? "" : "/home/daex/repo", pin: nil)
    }
    func ended(_ state: String, step: String = "done", deleted: Bool, keys: String = #""sourceMachineKey":"key-old","targetMachineKey":"key-new","#) throws -> CloudServerMove {
      let json = #"{"moveId":"m1","sourceInstanceId":"old","targetInstanceId":"new",\#(keys)"to":"full","state":"\#(state)","step":"\#(step)","sourceDeleted":\#(deleted)}"#
      return try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8))
    }
    for move in [try ended("done", deleted: true), try ended("failed", deleted: true)] {
      let moved = try XCTUnwrap(CloudTierRequestMovedChat(move, sourceKey: nil, chat: chat("KEY-OLD")))
      XCTAssertEqual([moved.machineKey(in: []), moved.projectId, moved.rootPath], ["key-new", "p1", "/home/daex/repo"])
      let personal = try XCTUnwrap(CloudTierRequestMovedChat(move, sourceKey: nil, chat: chat("key-old", project: "")), "a personal chat moves along too")
      XCTAssertEqual([personal.machineKey(in: []), personal.projectId], ["key-new", ""])
      XCTAssertNil(CloudTierRequestMovedChat(move, sourceKey: "key-old", chat: chat("another")), "a chat on another computer stays where it is")
      XCTAssertNil(CloudTierRequestMovedChat(move, sourceKey: "key-old", chat: nil))
    }
    // A record without the keys: the computers' own rows name them.
    let unnamed = try XCTUnwrap(CloudTierRequestMovedChat(try ended("done", deleted: true, keys: ""), sourceKey: "Key-Old", chat: chat("key-old")))
    let new = try JSONDecoder().decode(CloudServerInstance.self, from: Data(#"{"id":"new","status":"running","metadata":{"ade_machine_key":"key-new"}}"#.utf8))
    XCTAssertEqual(unnamed.machineKey(in: [new]), "key-new")
    XCTAssertNil(unnamed.machineKey(in: []), "not in the lists yet: tried again, never sent to the old computer")
    // The old computer stays, or may still: its chat is there.
    for move in [
      try ended("failed", deleted: false), try ended("cancelled", deleted: false),
      try ended("failed", step: "undo", deleted: true), try ended("copying", step: "copy", deleted: false),
    ] {
      XCTAssertNil(CloudTierRequestMovedChat(move, sourceKey: "key-old", chat: chat("key-old")), move.state)
    }
  }

  /// The server knows whether a cancel still works: one offered too late can't stop the copy.
  func testTheServerSaysWhetherAMoveCanBeCancelled() throws {
    func canCancel(_ state: String, _ said: String?) throws -> Bool {
      let json = #"{"moveId":"m1","sourceInstanceId":"old","to":"full","state":"\#(state)"\#(said.map { #","cancellable":\#($0)"# } ?? "")}"#
      return try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8)).canCancel
    }
    XCTAssertFalse(try canCancel("joining", "false"))
    XCTAssertTrue(try canCancel("copying", "true"))
    XCTAssertTrue(try canCancel("joining", nil))
    XCTAssertFalse(try canCancel("copying", nil))
  }

  /// A computer's actions wait while any move of it isn't settled, also behind a newer one that ended.
  func testAComputersMoveIsTheOneNotSettledElseTheNewest() throws {
    func move(_ id: String, _ createdAt: Int, _ state: String, step: String = "done", source: String = "box") throws -> CloudServerMove {
      let json = #"{"moveId":"\#(id)","sourceInstanceId":"\#(source)","to":"full","state":"\#(state)","step":"\#(step)","createdAt":\#(createdAt)}"#
      return try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8))
    }
    let undoing = try move("a", 1, "failed", step: "undo")
    let older = try move("b", 2, "failed"), newer = try move("c", 3, "failed"), other = try move("d", 9, "making", source: "elsewhere")
    for order in [[undoing, older, newer, other], [other, newer, older, undoing]] {
      XCTAssertEqual(cloudMove(of: "box", in: order)?.moveId, "a", "the server still settles which computer stays")
      XCTAssertEqual(cloudMove(of: "box", in: order.filter { $0 != undoing })?.moveId, "c")
    }
    XCTAssertNil(cloudMove(of: "none", in: [undoing, other]))
  }

  /// A kept lane's size with no tier is asked for by name also before the account's catalog is read:
  /// left out, the lane restarts at the default Small.
  func testAKeptLaneKeepsItsSizeBeforeTheCatalogIsRead() throws {
    func lane(_ size: String) throws -> CloudLaneWithoutComputer {
      let json = #"{"laneId":"l1","laneName":"web","type":"default","cpu":4,"memoryGb":16\#(size)}"#
      return try JSONDecoder().decode(CloudLaneWithoutComputer.self, from: Data(json.utf8))
    }
    let kept = try lane(#","sizeId":null,"shapeId":"c-4x16""#)
    let key = cloudKeptLaneRestartSizeId(kept, account: nil)
    XCTAssertEqual(key, "c-4x16")
    XCTAssertEqual(cloudSizeFields(key, in: [], orNearest: true), ["sizeId": "medium", "shapeId": "c-4x16"])
    XCTAssertEqual(cloudKeptLaneRestartSizeId(try lane(#","sizeId":"large""#), account: nil), "large")
    XCTAssertNil(cloudKeptLaneRestartSizeId(try lane(#","sizeId":"mac""#), account: nil), "a Mac is no Linux size")
    XCTAssertNil(cloudKeptLaneRestartSizeId(try lane(#","sizeId":null"#), account: nil), "a size DAEX no longer has")
  }

  /// Once a failed move left only the new computer, "Try again" would change a computer that was deleted.
  func testAFailedChangeIsNotRetriedOnceTheOldComputerIsGone() throws {
    func facts(_ rows: String) throws -> WorkCloudTierRequestFacts {
      let json = #"{"cardId":"cloud-tier-request:r1","variant":"cloud_tier_request","rows":[{"key":"tier_request_computer","icon":"info","text":"lane","detail":"box"},{"key":"tier_request_size","icon":"info","text":"To it","detail":"large"},{"key":"tier_request_answer","icon":"info","text":"Yes","detail":"now"}\#(rows)]}"#
      return try XCTUnwrap(WorkCloudTierRequestFacts(makeWorkAdeCardModel(from: try JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(json.utf8)))))
    }
    let failed = #",{"key":"tier_request_outcome","icon":"fail","text":"It stopped","detail":"failed"}"#
    let plain = try facts(failed)
    XCTAssertTrue(plain.canRetry(after: nil))
    XCTAssertFalse(plain.canRetry(after: .working("Moving")))
    let kept = try facts(failed + #",{"key":"tier_request_kept_target","icon":"info","text":"lane is on the new computer now."}"#)
    XCTAssertTrue(kept.keptTarget)
    XCTAssertFalse(kept.canRetry(after: nil))
    XCTAssertFalse(kept.canRetry(after: .failed("It stopped")), "not from this phone's own memory of it either")
    XCTAssertFalse(try facts("").canRetry(after: nil), "it hasn't ended")
  }

  /// The request's rows name each size by its tier, or by its own id when it has none.
  func testAnAgentsRequestNamesAnySize() throws {
    func facts(to: String, from: String?) throws -> WorkCloudTierRequestFacts? {
      let fromRow = from.map { #",{"key":"tier_request_from","icon":"info","text":"Now","detail":"\#($0)"}"# } ?? ""
      let json = #"{"cardId":"cloud-tier-request:r1","variant":"cloud_tier_request","rows":[{"key":"tier_request_computer","icon":"info","text":"lane","detail":"box"},{"key":"tier_request_size","icon":"info","text":"To it","detail":"\#(to)"}\#(fromRow)]}"#
      return WorkCloudTierRequestFacts(makeWorkAdeCardModel(from: try JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(json.utf8))))
    }
    for (to, from, toKey, fromKey) in [
      ("vm-2x8", "c-4x16", "vm-2x8", "c-4x16"), ("large", "small", "large", "small"), ("c-4x8", "vm-4x16", "medium", "xlarge"), ("gpu-8x64", nil, "gpu-8x64", nil),
    ] as [(String, String?, String, String?)] {
      let read = try XCTUnwrap(try facts(to: to, from: from))
      XCTAssertEqual(read.toSizeKey, toKey)
      XCTAssertEqual(read.fromSizeKey, fromKey)
    }
  }

  func testABootingChatIsInItsWorkstreamGroup() throws {
    func session(_ group: String) throws -> TerminalSessionSummary {
      let json = #"{"launchId":"l1","chatSessionId":"c1","laneId":"lane-1"\#(group)}"#
      let snapshot = try JSONDecoder().decode(ChatLaunchSnapshot.self, from: Data(json.utf8))
      return workChatLaunchOptimisticSession(ChatLaunchEntry(snapshot: snapshot, projectId: "p1", projectRootPath: nil, provider: "codex", hostAccepted: true))
    }
    let grouped = try session(#","workGroup":{"id":"g1","name":"Sizes"}"#)
    XCTAssertEqual(grouped.workGroup?.id, "g1")
    XCTAssertEqual(grouped.workGroup?.name, "Sizes")
    XCTAssertNil(try session("").workGroup)
  }

  @MainActor
  func testCloudCLISwitchUsesTheServerSelectionWhileSignInCatchesUp() throws {
    var entry = AccountCloudLaunchStore.Entry(launchId: "l1", prompt: "", provider: "claude", modelId: "claude-sonnet-5")
    XCTAssertEqual(entry.shownModelId, "claude-sonnet-5")
    let json = """
    {"launchId":"l1","kind":"lane","state":"waiting_for_sign_in",
     "signIn":{"kind":"terminal","provider":"claude","label":"Claude","needsPastedCode":false},
     "request":{"cli":{"provider":"codex","modelId":"gpt-5"}}}
    """
    let record = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(json.utf8))
    AccountCloudLaunchStore.take(record, into: &entry)
    XCTAssertEqual(entry.kind, "cli")
    XCTAssertEqual(entry.shownProvider, "codex")
    XCTAssertEqual(entry.shownModelId, "gpt-5")
    XCTAssertEqual(workCloudLaunchProviderLabel(entry, catalog: nil), "Codex")
    let pending = AccountCloudLaunchStore.PendingSwitch(label: "Codex")
    entry.pendingSwitch = pending
    AccountCloudLaunchStore.expirePendingSwitch(in: &entry, now: pending.startedAt.addingTimeInterval(59))
    XCTAssertNotNil(entry.pendingSwitch)
    AccountCloudLaunchStore.expirePendingSwitch(in: &entry, now: pending.startedAt.addingTimeInterval(60))
    XCTAssertNil(entry.pendingSwitch)
    XCTAssertEqual(entry.record, record)
  }

  /// A launch whose computer went away: a deleted lane leaves the lists and is no failure; a computer that
  /// nobody deleted stays there as one, with its Retry.
  @MainActor
  func testALaunchOfADeletedLaneLeavesTheLists() throws {
    let store = AccountCloudLaunchStore()
    let cases: [(state: String, gone: Bool, listed: Bool)] = [
      ("cancelled", true, false), ("failed", true, true), ("running", false, true),
    ]
    for c in cases {
      let json = #"{"launchId":"l1","state":"\#(c.state)","sessionId":"l1","projectOrigin":"github.com/acme/app","computerDeleted":\#(c.gone)}"#
      let record = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(json.utf8))
      for kind in ["chat", "lane"] {
        store.seedPreview(catalog: nil, catalogError: nil, entries: [
          AccountCloudLaunchStore.Entry(launchId: "l1", origin: "github.com/acme/app", prompt: "Fix it", record: record, kind: kind, laneId: "l1"),
        ])
        XCTAssertEqual(store.entries(forOrigin: "github.com/acme/app").count, c.listed ? 1 : 0, "\(kind) \(c.state)")
        XCTAssertEqual(store.openLaneLaunches(origin: nil).count, c.listed && kind == "lane" ? 1 : 0, "\(kind) \(c.state)")
      }
      XCTAssertEqual(record.laneDeleted, !c.listed, c.state)
    }
  }

  /// A retained launch created before a repository rename remains listed under the renamed origin.
  @MainActor
  func testEntriesMatchRenamedRepositoryAliasAndResolvedOrigin() throws {
    let store = AccountCloudLaunchStore()
    let summaryJson = #"{"launchId":"l-rename","state":"failed","projectOrigin":"github.com/team/old"}"#
    let summary = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(summaryJson.utf8))
    var entry = AccountCloudLaunchStore.Entry(
      launchId: "l-rename",
      origin: "github.com/team/old",
      prompt: "Resume",
      record: summary,
      kind: "lane",
      laneId: "l-rename"
    )
    store.seedPreview(catalog: nil, catalogError: nil, entries: [entry])
    let renamed = AccountProject(
      id: "proj-1",
      host: "github.com",
      repoId: 42,
      repoKey: "repo:github.com/team/new",
      owner: "team",
      name: "new",
      defaultBranch: "main",
      addedAt: 1,
      removedAt: nil,
      mergedInto: nil,
      aliases: ["repo:github.com/team/old"],
      copies: []
    )
    XCTAssertEqual(store.entries(forOrigin: "github.com/team/new", projects: [renamed]).map(\.launchId), ["l-rename"])
    XCTAssertEqual(store.entries(forOrigin: "github.com/team/other", projects: [renamed]).count, 0)

    let resolvedJson = #"{"launchId":"l-rename","state":"failed","projectOrigin":"github.com/team/new"}"#
    let resolved = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(resolvedJson.utf8))
    AccountCloudLaunchStore.take(resolved, into: &entry)
    XCTAssertEqual(entry.origin, "github.com/team/new")
    store.seedPreview(catalog: nil, catalogError: nil, entries: [entry])
    XCTAssertEqual(store.entries(forOrigin: "github.com/team/new", projects: []).map(\.launchId), ["l-rename"])
  }

  /// The server's answer decides a Retry, as on the desktop (`cloudLaunchRetryRoute`): no prompt runs twice.
  @MainActor func testARetryAsksTheServerWhereItGoes() throws {
    func record(_ state: String, instance: String? = "box-1", agent: String = "pending", gone: String? = nil, ended: Bool = true) throws -> CloudLaunchRecord {
      var fields: [String: Any] = ["launchId": "l1", "state": state, "stages": [["id": "agent", "label": "Start", "status": agent]]]
      fields["instanceId"] = instance
      if let gone { fields["computerDeletedBy"] = gone; if ended { fields["computerDeleted"] = true } }
      return try JSONDecoder().decode(CloudLaunchRecord.self, from: JSONSerialization.data(withJSONObject: fields))
    }
    let held = try record("failed")
    let cases: [(CloudLaunchRecord?, CloudLaunchRetryRoute, String)] = [
      (nil, .refused, "expired: a start would run the prompt again"),
      (try record("failed", gone: "other"), .server, "lost before the agent"),
      (try record("failed", agent: "running", gone: "other"), .refused, "lost while the agent started"),
      (try record("cancelled", agent: "done", gone: "person"), .follow, "its lane was deleted"),
      (try record("cancelled", gone: "person"), .follow, "its lane was deleted before the agent"),
      (try record("running", instance: "box-2"), .follow, "retried on another device"),
      (try record("failed", instance: "box-2"), .follow, "retried on another device, and failed there"),
      (try record("failed", agent: "failed"), .refused, "its agent began, on a computer that is there"),
      (try record("running", agent: "running"), .follow, "another device resumed it on the same computer"),
      (try record("done", agent: "done"), .follow, "it is done there by now"),
      (try record("failed"), .server, "failed before the agent"),
    ]
    for (server, route, why) in cases { XCTAssertEqual(cloudLaunchRetryRoute(held: held, server: server), route, why) }
    XCTAssertEqual(cloudLaunchRetryRoute(held: try record("draft", instance: nil), server: nil), .server)
    XCTAssertFalse(try record("cancelled", gone: "person", ended: false).laneDeleted, "a plain Cancel deletes its computer too")
    XCTAssertTrue(try record("failed", agent: "failed").retryRefused, "no Retry on a computer that is there either")

    // The Retry of another device failed the same way, on its own computer: nothing of the first failure stays.
    var entry = AccountCloudLaunchStore.Entry(launchId: "l1", prompt: "", record: try record("failed", gone: "other"))
    entry.startError = "The first computer was lost."
    entry.expired = true
    AccountCloudLaunchStore.take(try record("failed", instance: "box-2"), into: &entry)
    XCTAssertEqual(entry.record?.instanceId, "box-2")
    XCTAssertNil(entry.startError)
    XCTAssertFalse(entry.expired || entry.record?.computerGone == true)
  }

  /// Contract: lane-owned runners carry runnerLaneId/runnerGeneration and never
  /// a chat owner; they isolate from personal chats sharing the hidden primary
  /// lane, keep one active generation per owner and OS, and Pricing v3 picks
  /// one active runner preferring the session's most recent use.
  func testLaneRunnerDecodingOwnershipGenerationAndAdSelection() throws {
    func instance(_ json: String) throws -> CloudServerInstance {
      try JSONDecoder().decode(CloudServerInstance.self, from: Data(json.utf8))
    }
    let laneBorrowed = try instance(#"{"id":"inst-lane-runner","name":"DAEX Cloud","status":"running","pastDue":false,"metadata":{"ade_machine_key":"mk-lane"},"type":"vm","resources":{"cpu":4,"memory":8,"disk":20},"runnerLaneId":"lane-1","runnerChatId":"stale-chat","runnerGeneration":2,"runnerProjectOrigin":"github.com/Acme/App"}"#)
    XCTAssertEqual(laneBorrowed.runnerLaneId, "lane-1")
    XCTAssertNil(laneBorrowed.runnerChatId, "a lane-owned runner is never exposed as a chat's property")
    XCTAssertEqual(laneBorrowed.runnerGeneration, 2)
    XCTAssertTrue(laneBorrowed.isBorrowed && laneBorrowed.isLaneBorrowed)
    let laneMachine = try XCTUnwrap(cloudPhoneMachine(from: laneBorrowed))
    XCTAssertNil(laneMachine.runnerChatId)
    XCTAssertEqual(laneMachine.runnerLaneId, "lane-1")
    XCTAssertEqual(laneMachine.runnerGeneration, 2)
    XCTAssertFalse(laneMachine.noLane, "a lane-owned borrowed computer is not a legacy no-lane computer")
    let decodedMachine = try JSONDecoder().decode(CloudPhoneMachine.self, from: Data(#"{"instanceId":"inst-direct","state":"running","runnerLaneId":"lane-direct","runnerGeneration":3}"#.utf8))
    XCTAssertEqual(decodedMachine.runnerLaneId, "lane-direct")
    XCTAssertNil(decodedMachine.runnerChatId)
    XCTAssertEqual(decodedMachine.runnerGeneration, 3)

    let laneOld = try instance(#"{"id":"lane-old","name":"DAEX Cloud","status":"running","pastDue":false,"metadata":{"ade_machine_key":"mk-lane-old"},"runnerLaneId":"lane-1","runnerGeneration":1}"#)
    let laneNew = try instance(#"{"id":"lane-new","name":"DAEX Cloud","status":"running","pastDue":false,"metadata":{"ade_machine_key":"mk-lane-new"},"runnerLaneId":"lane-1","runnerGeneration":2}"#)
    let laneMac = try instance(#"{"id":"lane-mac","name":"DAEX Cloud Mac","status":"running","pastDue":false,"metadata":{"ade_machine_key":"mk-lane-mac"},"os":"mac","runnerLaneId":"lane-1","runnerGeneration":2}"#)
    let legacyChat = try instance(#"{"id":"legacy","name":"DAEX Cloud","status":"running","pastDue":false,"metadata":{"ade_machine_key":"mk-legacy"},"runnerChatId":"chat-personal"}"#)
    let sleeping = try instance(#"{"id":"sleeping","name":"DAEX Cloud","status":"sleeping","pastDue":false,"metadata":{},"runnerLaneId":"lane-1","runnerGeneration":2}"#)

    XCTAssertEqual(Set(cloudCurrentRunnerInstances([laneOld, laneNew, laneMac, legacyChat]).map(\.id)), ["lane-new", "lane-mac", "legacy"])
    XCTAssertFalse(cloudRunnerIsOwned(by: laneNew, chatId: "chat-personal", laneId: "lane-1", personalChat: true))
    XCTAssertTrue(cloudRunnerIsOwned(by: laneNew, chatId: "chat-other", laneId: "lane-1", personalChat: false))
    XCTAssertFalse(cloudRunnerIsOwned(by: laneNew, chatId: "lane-1", laneId: nil, personalChat: false), "lane rows are never inferred from a chat id")
    XCTAssertTrue(cloudRunnerIsOwned(by: legacyChat, chatId: "chat-personal", laneId: nil, personalChat: true))

    func active(_ instances: [CloudServerInstance], chat: String, lane: String?, personal: Bool = false, uses: [AgentChatRemoteWorkUse] = [], own: String? = nil) -> String? {
      cloudActiveRunnerForSession(
        instances: instances, chatId: chat, laneId: lane, personalChat: personal,
        recentWork: uses, ownCloudInstanceId: own
      )?.id
    }
    XCTAssertEqual(active([laneOld, laneNew, laneMac, legacyChat], chat: "chat-a", lane: "lane-1"), "lane-new")
    let usedMac = AgentChatRemoteWorkUse(machineKey: "MK-LANE-MAC", machineName: "Mac", lastStartedAt: "2026-12-28T10:00:00Z")
    XCTAssertEqual(active([laneNew, laneMac, legacyChat], chat: "chat-a", lane: "lane-1", uses: [usedMac]), "lane-mac")
    XCTAssertEqual(active([laneNew, legacyChat], chat: "chat-personal", lane: "lane-1", personal: true), "legacy")
    XCTAssertNil(active([laneNew], chat: "chat-personal", lane: "lane-1", personal: true))
    XCTAssertNil(active([laneOld, sleeping], chat: "chat-a", lane: "lane-1"))
    XCTAssertNil(active([laneNew], chat: "chat-a", lane: "lane-1", own: "inst-own"))
    XCTAssertNil(active([laneNew], chat: "chat-b", lane: "lane-2"))
  }
}
