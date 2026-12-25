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
    XCTAssertNotNil(cloudSizeDiskRefusal(small, diskGb: 20, from: cloudShape(ofId: "c-4x8")))
    XCTAssertNil(cloudSizeDiskRefusal(medium, diskGb: 40, from: cloudShape(ofId: "vm-4x8")))
  }

  func testGrowingADiskSaysWhenUnusedDaysGetShorter() {
    XCTAssertEqual(
      cloudIdleDaysAfterGrowSentence(freePlan: false, fromGb: 20, toGb: 30),
      "With a 30 GB disk, DAEX Cloud deletes this computer after 4 days unused, not 10, unless an automation or a waiting chat can wake it."
    )
    let cases: [(free: Bool, from: Double, to: Int, days: String?)] = [
      (false, 12, 20, nil), (false, 30, 40, nil), (false, 30, 50, "2 days unused, not 4"), (false, 10, 60, "2 days unused, not 10"),
      (true, 20, 30, nil), (true, 20, 50, "2 days unused, not 3"),
    ]
    for c in cases {
      let sentence = cloudIdleDaysAfterGrowSentence(freePlan: c.free, fromGb: c.from, toGb: c.to)
      XCTAssertEqual(sentence == nil, c.days == nil, "\(c)")
      if let days = c.days { XCTAssertEqual(sentence?.contains(days), true, "\(c): \(sentence ?? "")") }
    }
  }

  func testTheIdleDeletionSaysHoursInItsLastDay() {
    let hour = 3_600_000.0
    let cases: [(hours: Double, expected: String)] = [
      (0.2, "deleted within the hour"), (1, "deleted in 1 hour"), (19, "deleted in 19 hours"), (24, "deleted in 1 day"), (48, "deleted in 2 days"),
    ]
    for c in cases { XCTAssertEqual(cloudIdleCleanupWhen(c.hours * hour, now: 0), c.expected) }
  }

  // MARK: Launches and moves

  func testALaunchMovedUpTo16GbReadsAsItsRealSize() throws {
    let json = #"{"launchId":"l1","state":"making","sizeId":"medium","shapeId":"c-4x16","autoSize":null,"autoSizeShape":{"shapeId":"c-4x16","note":"Setup needed more than 8 GB."}}"#
    let record = try JSONDecoder().decode(CloudLaunchRecord.self, from: Data(json.utf8))
    XCTAssertEqual(record.sizeKey, "c-4x16")
    XCTAssertEqual(record.autoSizeNote, "Setup needed more than 8 GB.")
    XCTAssertEqual(cloudSizeLabel(key: record.sizeKey, in: []), "Standard 4 CPU, 16 GB")
  }

  /// A failed move opens the new computer only when the server kept it.
  func testAFailedMoveNamesTheComputerItKept() throws {
    func kept(_ state: String, _ deleted: String) throws -> String? {
      let json = #"{"moveId":"m1","sourceInstanceId":"old","targetInstanceId":"new","to":"full","state":"\#(state)","sourceDeleted":\#(deleted)}"#
      return try JSONDecoder().decode(CloudServerMove.self, from: Data(json.utf8)).keptTargetId
    }
    XCTAssertEqual(try kept("failed", "true"), "new")
    XCTAssertNil(try kept("failed", "false"))
    XCTAssertNil(try kept("failed", "null"))
    XCTAssertNil(try kept("done", "true"))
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
}
