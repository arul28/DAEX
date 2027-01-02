import XCTest
@testable import ADE

/// How long the credits left last at a size or on one computer, at the price
/// the account pays now (Pricing v3), as the desktop's "Left at this size"
/// counts it. A wrong number here tells a person their credits run out
/// sooner (or later) than they do.
final class CloudHoursAtPriceTests: XCTestCase {
  private static func tier(_ id: String, full: Int, ad: Int?) -> CloudPhoneTier {
    CloudPhoneTier(id: id, label: id.capitalized, type: "default", cpu: 4, memoryGb: 8, multiplierMilli: full, diskMaxGb: nil, adMultiplierMilli: ad)
  }

  private static func pricing(available: Bool = true, on: Bool, computers: [CloudPricingState.Price] = []) -> CloudPricingState {
    CloudPricingState(
      creditScale: 10,
      ads: .init(available: available, on: on, startsOn: false, noticeSeen: true, discountPct: 20, windowMinutes: 60),
      computers: computers
    )
  }

  func testTimeLeftCountsThePricePaidNow() {
    // Medium: 10 credits an hour, 8 with ads. 416 credits = 41_600.
    let medium = Self.tier("medium", full: 1000, ad: 800)
    let freeSmall = Self.tier("small", full: 500, ad: 0)
    let keptFull = CloudPricingState.Price(now: "full", reason: "x", rateMilli: 1000, otherRateMilli: 800, instanceId: "kept")
    let atAd = CloudPricingState.Price(now: "ad", reason: nil, rateMilli: 800, otherRateMilli: 1000, instanceId: "ad")
    let cases: [(name: String, shown: String, expected: String)] = [
      ("Free, ads on, Medium", medium.atPriceNow(Self.pricing(on: true)).hoursLeftLabel(41_600), "52\u{00A0}h"),
      ("Free, ads on, Small free with ads", freeSmall.atPriceNow(Self.pricing(on: true)).hoursLeftLabel(41_600), "Unlimited"),
      ("Free, ads off, Small uses credits", freeSmall.atPriceNow(Self.pricing(on: false)).hoursLeftLabel(41_600), "83\u{00A0}h"),
      ("Pro, ads on, Medium", medium.atPriceNow(Self.pricing(on: true)).hoursLeftLabel(500_000), "625\u{00A0}h"),
      ("Pricing v3 off: unchanged", medium.atPriceNow(nil).hoursLeftLabel(41_600), "41\u{00A0}h"),
      ("ads off", medium.atPriceNow(Self.pricing(on: false)).hoursLeftLabel(41_600), "41\u{00A0}h"),
      ("no ads in this country", medium.atPriceNow(Self.pricing(available: false, on: true)).hoursLeftLabel(41_600), "41\u{00A0}h"),
      ("a computer kept at the full price while ads are on",
       medium.atComputerPriceNow(Self.pricing(on: true, computers: [keptFull]), instanceId: "kept").hoursLeftLabel(41_600), "41\u{00A0}h"),
      ("a computer at the ad price",
       medium.atComputerPriceNow(Self.pricing(on: true, computers: [atAd]), instanceId: "ad").hoursLeftLabel(41_600), "52\u{00A0}h"),
      ("a computer the server lists no price for: the size's price now",
       medium.atComputerPriceNow(Self.pricing(on: true), instanceId: "other").hoursLeftLabel(41_600), "52\u{00A0}h"),
      ("Pricing v3 off, one computer: unchanged", medium.atComputerPriceNow(nil, instanceId: "kept").hoursLeftLabel(41_600), "41\u{00A0}h"),
    ]
    for item in cases {
      XCTAssertEqual(item.shown, item.expected, item.name)
    }
  }

  func testFreeModelAllowanceAndPlanFieldsPreserveRunnableCloudDefaults() throws {
    let json = """
      {
        "modelIds": ["opencode/ade-free/deepseek-v4.1-flash-1214", "opencode/ade-free/glm-5.3-flash"],
        "available": true, "throttle": "slowed", "throttleReason": "background",
        "usage": { "leftPercent": 0, "resetsAt": 4102444800000 },
        "noBarModelIds": ["opencode/ade-free/glm-5.3-flash"],
        "upgradeModelIds": ["opencode/ade-free/particle-1"]
      }
      """
    let free = try JSONDecoder().decode(CloudFreeModelsState.self, from: Data(json.utf8))
    let glm = "opencode/ade-free/glm-5.3-flash"
    let zen = workFreeModelFallbackDefaultId
    XCTAssertEqual(free.throttleReason, "background")
    XCTAssertEqual(free.noBarModelIds, [glm])
    XCTAssertEqual(free.upgradeModelIds, ["opencode/ade-free/particle-1"])
    XCTAssertFalse(free.offers("opencode/ade-free/particle-1"))
    XCTAssertEqual(free.listed(onVersion: "1.2.154-beta.13", current: nil).upgradeModelIds, [])
    XCTAssertEqual(workCloudFreeDefaultModelId(freeModels: free, listedModelIds: free.modelIds + [zen]), glm)
    XCTAssertEqual(workCloudFreeDefaultModelId(freeModels: free, listedModelIds: ["opencode/ade-free/deepseek-v4.1-flash-1214", zen]), zen)

    let legacy = #"{"available":true,"usage":{"leftPercent":0,"resetsAt":4102444800000}}"#
    let old = try JSONDecoder().decode(CloudFreeModelsState.self, from: Data(legacy.utf8))
    XCTAssertNil(old.throttleReason)
    XCTAssertNil(old.upgradeModelIds)
    XCTAssertNil(old.noBarModelIds)
    XCTAssertEqual(workCloudFreeDefaultModelId(freeModels: old, listedModelIds: [glm, zen]), zen)
  }

  /// Consent: no message goes to the ad partner before a yes, a no is never asked over or sent
  /// elsewhere, and nothing goes without Apple's tracking answer.
  func testFreeModelSendWaitsForAdsAndTracking() {
    let granted = CloudSponsoredState.granted, declined = CloudSponsoredState.declined
    let authorized = CloudSponsoredTracking.authorized, unasked = CloudSponsoredTracking.notDetermined
    let cases: [(name: String, consent: String?, tracking: String, turningOn: Bool, expected: WorkFreeModelsSendStep)] = [
      ("starts on or agreed, tracking allowed", granted, authorized, false, .send),
      ("starts on or agreed, Apple never asked", granted, unasked, false, .askTracking),
      ("starts on or agreed, tracking refused", granted, "denied", false, .sheet),
      ("never answered where a yes is needed", nil, authorized, false, .sheet),
      ("said no", declined, authorized, false, .adsOff),
      ("said no, tracking off", declined, "denied", false, .adsOff),
      ("Turn ads on after a no asks again", declined, authorized, true, .sheet),
    ]
    for item in cases {
      let free = CloudFreeModelsState(modelIds: ["opencode/ade-free/glm-5.3-flash"], available: true, consent: item.consent)
      XCTAssertEqual(workFreeModelsSendStep(free, tracking: item.tracking, turningOn: item.turningOn), item.expected, item.name)
    }
    XCTAssertEqual(workAdeFreeHeldRefusal(message: "Turn on DAEX Free Models first.", detail: "free_models_consent"), .consent)
    XCTAssertNil(workAdeFreeHeldRefusal(
      message: "DAEX Free Models need tracking allowed for DAEX on the iPhone watching this chat.", detail: "free_models_consent"
    ))
  }

  /// A recent text wake heuristic must never obscure an explicit account refusal
  /// or a deleted cloud computer, while still waking a resting non-deleted
  /// `cloud-saved:<key>` scout when the account allows starting it.
  @MainActor
  func testScoutTextWakeRespectsAccountRefusalAndDeletedState() {
    let sync = SyncService(database: DatabaseService(), keychain: KeychainService())
    let store = AccountCloudStore()
    let savedKey = sync.cloudSavedFleetKey(accountMachineKey: "acct-scout-1")
    let now = Date()
    sync.scoutTextWake = ScoutTextWake(botId: "bot-1", fleetKey: savedKey, textedAt: now, since: now)

    let restingBox = CloudServerInstance(
      id: "inst-scout-1",
      name: "Scout",
      status: "stopped",
      pastDue: false,
      metadata: ["ade_machine_key": "acct-scout-1"]
    )
    sync.cloudServerInstances = [restingBox]
    XCTAssertEqual(cloudLaneState(fleetKey: savedKey, sync: sync, store: store), .waking)

    store.seedPreview(
      access: .init(enabled: false, readOnly: true, reason: "Account is out of credits."),
      account: nil
    )
    XCTAssertEqual(
      cloudLaneState(fleetKey: savedKey, sync: sync, store: store),
      .refused("Account is out of credits.")
    )

    sync.cloudServerInstances = []
    store.seedPreview(access: nil, account: nil)
    XCTAssertEqual(cloudLaneState(fleetKey: savedKey, sync: sync, store: store), .deleted)
  }

  /// Event wakes (scout texts) do not carry a fresh interactive ad proof: at 0
  /// credits on Free with ads on, a resting Small without a live proof stays
  /// asleep instead of spinning a text wake, while a live 0-rate proof or a
  /// paid Small (0 full rate) still wakes.
  @MainActor
  func testScoutTextWakeMatchesServerEventWakeAdProofEligibility() throws {
    let nowMs = 1_700_000_000_000.0
    let boxData = Data(#"""
      {
        "id": "inst-scout-v3",
        "name": "Scout",
        "status": "stopped",
        "pastDue": false,
        "metadata": { "ade_machine_key": "acct-scout-v3" },
        "type": "default",
        "resources": { "cpu": 2, "memory": 4, "disk": 20 }
      }
      """#.utf8)
    let box = try JSONDecoder().decode(CloudServerInstance.self, from: boxData)
    func makeAccount(plan: String, rules: String, smallFull: Int, computerPriceJSON: String) throws -> CloudPhoneAccount {
      let json = #"""
        {
          "plan": "\#(plan)",
          "rules": "\#(rules)",
          "hours": { "state": "zero", "usedMilli": 5000, "includedMilli": 5000, "leftMilli": 0 },
          "catalog": {
            "plans": { "free": { "includedMilli": 5000 }, "paid": { "includedMilli": 50000 } },
            "sizes": [{ "id": "c-2x4", "offered": true, "type": "default", "tier": "small", "label": "Small", "cpu": 2, "memoryGb": 4, "multiplierMilli": \#(smallFull), "adMultiplierMilli": 0 }]
          },
          "pricing": {
            "creditScale": 10,
            "ads": { "available": true, "on": true, "startsOn": false, "noticeSeen": true, "discountPct": 20, "windowMinutes": 60 },
            "computers": [\#(computerPriceJSON)]
          }
        }
        """#
      return try JSONDecoder().decode(CloudPhoneAccount.self, from: Data(json.utf8))
    }

    let noProof = try makeAccount(
      plan: "free", rules: "free", smallFull: 500,
      computerPriceJSON: #"{"instanceId":"inst-scout-v3","now":"full","reason":"not_in_use","rateMilli":500,"otherRateMilli":0}"#
    )
    XCTAssertNotNil(noProof.catalog)
    XCTAssertEqual(cloudStartSize(of: box, account: noProof), .small)
    XCTAssertTrue(cloudEventWakeOutOfCredits(noProof, instance: box, nowMs: nowMs))

    // Catalog fallback when pricing.computers omits the instance.
    let noProofCatalogOnly = try makeAccount(plan: "free", rules: "free", smallFull: 500, computerPriceJSON: "")
    XCTAssertTrue(cloudEventWakeOutOfCredits(noProofCatalogOnly, instance: box, nowMs: nowMs))

    let liveProof = try makeAccount(
      plan: "free", rules: "free", smallFull: 500,
      computerPriceJSON: #"{"instanceId":"inst-scout-v3","now":"ad","rateMilli":0,"otherRateMilli":500,"adUntil":1700000060000}"#
    )
    XCTAssertFalse(cloudEventWakeOutOfCredits(liveProof, instance: box, nowMs: nowMs))

    let expiredProof = try makeAccount(
      plan: "free", rules: "free", smallFull: 500,
      computerPriceJSON: #"{"instanceId":"inst-scout-v3","now":"ad","rateMilli":0,"otherRateMilli":500,"adUntil":1699999999000}"#
    )
    XCTAssertTrue(cloudEventWakeOutOfCredits(expiredProof, instance: box, nowMs: nowMs))

    let paidSmall = try makeAccount(plan: "paid", rules: "paid", smallFull: 0, computerPriceJSON: "")
    XCTAssertFalse(cloudEventWakeOutOfCredits(paidSmall, instance: box, nowMs: nowMs))

    // Wire-through into cloudLaneState: Free Small with ads on and no live proof stays .asleep, not .waking.
    let sync = SyncService(database: DatabaseService(), keychain: KeychainService())
    let store = AccountCloudStore()
    let savedKey = sync.cloudSavedFleetKey(accountMachineKey: "acct-scout-v3")
    let now = Date()
    sync.scoutTextWake = ScoutTextWake(botId: "bot-v3", fleetKey: savedKey, textedAt: now, since: now)
    sync.cloudServerInstances = [box]
    store.seedPreview(access: nil, account: noProof)
    XCTAssertEqual(cloudLaneState(fleetKey: savedKey, sync: sync, store: store), .asleep)

    // Pricing v3 off (server omits `pricing`): a zero-rate paid Small still preserves .waking
    // for a matching scout text, while an unknown-size / charged computer still reports .refused.
    let paidSmallNoPricingJSON = #"""
      {
        "plan": "paid",
        "rules": "paid",
        "hours": { "state": "zero", "usedMilli": 50000, "includedMilli": 50000, "leftMilli": 0 },
        "catalog": {
          "plans": { "free": { "includedMilli": 5000 }, "paid": { "includedMilli": 50000 } },
          "sizes": [{ "id": "c-2x4", "offered": true, "type": "default", "tier": "small", "label": "Small", "cpu": 2, "memoryGb": 4, "multiplierMilli": 0 }]
        }
      }
      """#
    let paidSmallNoPricing = try JSONDecoder().decode(CloudPhoneAccount.self, from: Data(paidSmallNoPricingJSON.utf8))
    XCTAssertNil(paidSmallNoPricing.pricing)
    store.seedPreview(access: nil, account: paidSmallNoPricing)
    XCTAssertEqual(cloudLaneState(fleetKey: savedKey, sync: sync, store: store), .waking)

    let unknownSizeBox = CloudServerInstance(
      id: "inst-scout-v3",
      name: "Scout",
      status: "stopped",
      pastDue: false,
      metadata: ["ade_machine_key": "acct-scout-v3"]
    )
    sync.cloudServerInstances = [unknownSizeBox]
    if case .refused? = cloudLaneState(fleetKey: savedKey, sync: sync, store: store) {
      // Expected: unknown size at 0 credits without pricing cannot prove 0-rate wake.
    } else {
      XCTFail("Expected .refused for unknown-size computer at 0 credits without pricing")
    }
  }
}
