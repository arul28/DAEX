import AppTrackingTransparency
import Foundation
import GravitySDK
import OSLog
import UIKit

let cloudSponsoredLog = Logger(subsystem: "com.ade.ios", category: "cloud-sponsored")

// Sponsored cards in ADE Cloud chats (Gravity, `apps/account-directory/src/cloud/gravity.ts`).
//
// Account-wide, like the plan: the account server decides everything (its
// switch, the Free plan, the country, the person's answer, and that a chat's
// computer is one of the account's ADE Cloud computers). The phone reads the
// answer from `GET /cloud/account` (`CloudPhoneAccount.sponsored`), asks for a
// card at the right moment, and shows what comes back. Every call here takes
// the account token and no machine pin: none of them runs on a computer.
//
// The desktop's version is `apps/desktop/src/renderer/components/chat/sponsored/`.
// Nothing here rewards a view or a click.

// MARK: - Wire shapes (`CloudSponsored*` in contract.ts)

/// Whether the account's ADE Cloud chats show sponsored cards (`CloudSponsoredState`).
struct CloudSponsoredState: Decodable, Equatable {
  /// Cards may show in this account's ADE Cloud chats now, once `consent` is granted.
  let ads: Bool
  /// `granted`, `declined`, or nil when the one-time question was never answered.
  let consent: String?
  /// Gravity's test ads: nothing is paid or counted.
  let test: Bool
  /// Free's Small computers are unlimited only while sponsored cards are on,
  /// in the US: here a no (or no answer) has them use hours, at half a
  /// Medium-hour an hour. Also sent abroad while a US look in the last week
  /// keeps Small free. Nil while the server's rule is off, on a paid plan,
  /// and otherwise outside the US (`smallOutsideUS`). The question and
  /// Settings say so.
  let smallNeedsCards: Bool?
  /// Where this account's cards show, as the server assigns it. An older
  /// server sends nothing, and an unknown value reads the same: under the reply.
  let format: CloudSponsoredFormat
  /// Cards start on where the person is (the US): instead of the question,
  /// the first cloud chat (or Settings) tells them cards are on, with Turn
  /// off beside it. Sent only while there is no answer.
  let startsOn: Bool
  /// A yes needs a second, separate confirm: the person opted out under US
  /// rules (a no in the US, or a browser's Global Privacy Control from the
  /// US). The question's yes and Settings' switch ask again (`turnOnConfirm`).
  let confirmYes: Bool
  /// The no came from a browser's Global Privacy Control (it opts the whole
  /// account out from the US): Settings says so (`gpcOffLine`).
  let gpcOff: Bool
  /// A yes, but nobody has opened a cloud chat from the US for 7 days (or
  /// ever): Small uses credits until the next one. Settings says so.
  let smallNeedsLook: Bool
  /// Free, read from outside the US: cards keep Small free only in the US, so
  /// here it uses credits, cards or not. Settings says so.
  let smallOutsideUS: Bool

  static let granted = "granted"
  static let declined = "declined"
  /// The notice that cards are on was shown: saved as a yes of its own kind (`CloudSponsoredChoice`).
  static let notice = "notice"

  init(ads: Bool, consent: String?, test: Bool, smallNeedsCards: Bool? = nil, format: CloudSponsoredFormat = .belowReply, startsOn: Bool = false, confirmYes: Bool = false, gpcOff: Bool = false, smallNeedsLook: Bool = false, smallOutsideUS: Bool = false) {
    self.ads = ads
    self.consent = consent
    self.test = test
    self.smallNeedsCards = smallNeedsCards
    self.format = format
    self.startsOn = startsOn
    self.confirmYes = confirmYes
    self.gpcOff = gpcOff
    self.smallNeedsLook = smallNeedsLook
    self.smallOutsideUS = smallOutsideUS
  }

  private enum CodingKeys: String, CodingKey { case ads, consent, test, smallNeedsCards, format, startsOn, confirmYes, gpcOff, smallNeedsLook, smallOutsideUS }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ads = c.lenient(Bool.self, forKey: .ads) ?? false
    let raw = c.lenient(String.self, forKey: .consent)
    consent = raw == Self.granted || raw == Self.declined ? raw : nil
    test = c.lenient(Bool.self, forKey: .test) ?? false
    smallNeedsCards = c.lenient(Bool.self, forKey: .smallNeedsCards)
    format = c.lenient(String.self, forKey: .format).flatMap(CloudSponsoredFormat.init(rawValue:)) ?? .belowReply
    startsOn = c.lenient(Bool.self, forKey: .startsOn) ?? false
    confirmYes = c.lenient(Bool.self, forKey: .confirmYes) ?? false
    gpcOff = c.lenient(Bool.self, forKey: .gpcOff) ?? false
    smallNeedsLook = c.lenient(Bool.self, forKey: .smallNeedsLook) ?? false
    smallOutsideUS = c.lenient(Bool.self, forKey: .smallOutsideUS) ?? false
  }

  /// What Gravity gets, as the question, the notice and Settings say it.
  static let sends = CloudAdPriceWords.dataLine
  /// The second confirm before a yes (`confirmYes`).
  static let turnOnConfirm = "\(sends) You can turn them off any time in Settings › \(Brand.cloudName)."
  /// Why cards are off when a browser's Global Privacy Control turned them off (`gpcOff`).
  static let gpcOffLine = "A browser you use sends Global Privacy Control, which turned sponsored cards off for your account. To keep them on there, turn them on from that browser."

  var granted: Bool { consent == Self.granted }
  /// No answer yet, and cards start on here: the person is told, not asked.
  var toldOn: Bool { startsOn && consent == nil }
  /// The server's rule is on: a no has Free's Small computers use hours.
  var smallUsesHoursWithoutCards: Bool { smallNeedsCards == true }
}

/// ADE Free Models for the account (`CloudFreeModelsState`,
/// `CloudPhoneAccount.freeModels`): models paid for by the
/// sponsored cards in the chats that use them, on any plan and any machine. The
/// account server decides; the phone shows the answer. Absent from the account
/// while the server's switch or key is off: nothing of them shows.
/// A non-lock Free Models hold from the server (`no_ads`, `no_ads_slowed`, `network`).
struct CloudFreeModelsHold: Decodable, Equatable {
  let reason: String
  let sentence: String
}

struct CloudFreeModelsState: Decodable, Equatable {
  /// The ADE model ids the account may pick (`opencode/ade-free/<alias>`).
  let modelIds: [String]
  /// They run for this person from where they are now. False with `reason`
  /// (`country`, `unavailable`).
  let available: Bool
  let reason: String?
  /// `granted`, `declined`, or nil when the one-time sheet was never answered
  /// (or was for an older terms version).
  let consent: String?
  /// Where cards show in these chats. An unknown value reads as under the reply.
  let format: CloudSponsoredFormat
  /// Gravity's test ads: nothing is paid.
  let test: Bool
  /// The Free plan's GitHub rule holds them (`CloudFreeModelsLock`): the rows
  /// stay listed, shown locked, and none is picked. Nil: unlocked.
  let locked: CloudFreeModelsLock?
  /// Non-lock hold: ad-fill pause/slowdown or crowded unverified network.
  let hold: CloudFreeModelsHold?
  /// Slowed in the background or slowed/paused without card requests.
  let throttle: String?
  /// What is left of the day's allowance. Nil from a server that doesn't send it.
  let usage: CloudFreeModelsUsage?
  let noBarModelIds: [String]?
  let upgradeModelIds: [String]?
  let throttleReason: String?

  init(
    modelIds: [String], available: Bool, reason: String? = nil, consent: String? = nil,
    format: CloudSponsoredFormat = .belowReply, test: Bool = false, locked: CloudFreeModelsLock? = nil,
    hold: CloudFreeModelsHold? = nil,
    throttle: String? = nil, usage: CloudFreeModelsUsage? = nil, noBarModelIds: [String]? = nil,
    upgradeModelIds: [String]? = nil, throttleReason: String? = nil
  ) {
    self.modelIds = modelIds
    self.available = available
    self.reason = reason
    self.consent = consent
    self.format = format
    self.test = test
    self.locked = locked
    self.hold = hold
    self.throttle = throttle
    self.usage = usage
    self.noBarModelIds = noBarModelIds
    self.upgradeModelIds = upgradeModelIds
    self.throttleReason = throttleReason
  }

  private enum CodingKeys: String, CodingKey { case modelIds, available, reason, consent, format, test, locked, hold, throttle, usage, noBarModelIds, upgradeModelIds, throttleReason }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    modelIds = c.lenient([String].self, forKey: .modelIds) ?? []
    available = c.lenient(Bool.self, forKey: .available) ?? false
    reason = c.lenient(String.self, forKey: .reason)
    let raw = c.lenient(String.self, forKey: .consent)
    consent = raw == CloudSponsoredState.granted || raw == CloudSponsoredState.declined ? raw : nil
    format = c.lenient(String.self, forKey: .format).flatMap(CloudSponsoredFormat.init(rawValue:)) ?? .belowReply
    test = c.lenient(Bool.self, forKey: .test) ?? false
    locked = c.lenient(CloudFreeModelsLock.self, forKey: .locked)
    hold = c.lenient(CloudFreeModelsHold.self, forKey: .hold)
    let throttleRaw = c.lenient(String.self, forKey: .throttle)
    throttle = throttleRaw == Self.slowed || throttleRaw == Self.paused ? throttleRaw : nil
    usage = c.lenient(CloudFreeModelsUsage.self, forKey: .usage)
    noBarModelIds = c.lenient([String].self, forKey: .noBarModelIds)
    upgradeModelIds = c.lenient([String].self, forKey: .upgradeModelIds)
    throttleReason = c.lenient(String.self, forKey: .throttleReason)
  }

  /// The day's allowance to draw in the DAEX Cloud card: only for an account
  /// that uses these models, where they run (`freeModelsUsageInCards`).
  var usageInCards: CloudFreeModelsUsage? { available && granted && locked == nil ? usage : nil }

  var granted: Bool { consent == CloudSponsoredState.granted }

  static let slowed = "slowed"
  static let paused = "paused"

  /// The calm line a throttled chat shows above its prompt box (the desktop's words).
  static let throttleLine = "Ads pay for \(Brand.name) Free Models. Keep this chat on screen so an ad can show."
  /// A paused chat's line: its next reply waits for an ad (the desktop's words, prefixed "Paused.").
  static let pausedLine = "Paused. \(throttleLine)"

  /// This model is listed but the GitHub rule holds it: picking it opens the lock sheet.
  func isLocked(_ modelId: String) -> Bool {
    locked != nil && lists(modelId)
  }

  /// The account lists this model and it runs here now.
  func lists(_ modelId: String) -> Bool {
    guard available, let model = workAdeFreeModel(modelId: modelId) else { return false }
    return modelIds.contains { workAdeFreeModel(modelId: $0)?.alias == model.alias }
  }

  /// The pickers offer this model: listed, and not turned off in Settings
  /// (`declined`); the Settings card turns them back on (the desktop's rule).
  func offers(_ modelId: String) -> Bool {
    consent != CloudSponsoredState.declined && lists(modelId)
  }

  /// The same state with only the models a picker lists for a computer on this
  /// DAEX version and a chat on `current`. Without `usage`, which moves often
  /// and does not change catalog membership.
  func listed(onVersion version: String?, current: String?) -> CloudFreeModelsState {
    let listedIds = workListedAdeFreeModelIds(modelIds, version: version, current: current)
    return CloudFreeModelsState(
      modelIds: listedIds,
      available: available, reason: reason, consent: consent, format: format, test: test, locked: locked, hold: hold, throttle: throttle,
      noBarModelIds: noBarModelIds?.filter { listedIds.contains($0) },
      upgradeModelIds: upgradeModelIds.map { workListedAdeFreeModelIds($0, version: version, current: nil) },
      throttleReason: throttleReason
    )
  }

  /// What the one-time sheet says, as the server's terms say it
  /// (`CLOUD_FREE_MODELS_TERMS_VERSION`).
  static let sheetTitle = "Use \(Brand.name) Free Models?"
  static let sheetLead = "Ads pay for these models. Some are included with Plus, Pro and Max."
  static let sheetAds = "An ad can appear while you wait or after the reply"
  static let sheetPartner = "Our ad partner may collect chat information to improve its ads."
  /// The "Why this ad" sheet's privacy line, not on the one-time sheet.
  static let whyReceives = "\(Brand.name) shares your messages, replies, what the agent reads, your IP address and a hashed email with our ad partner. Our partner can keep and use these for its business, including ads. Other model providers may run some chats."
  static let sheetPrivate = "Best for work that isn't private"
  /// The iPhone's own line, outside the terms: Gravity takes no call without the
  /// hashed email, and Apple lets this app send it only with tracking allowed.
  static let sheetIPhoneTracking = "On iPhone, Apple asks next whether \(Brand.name) may track. These models need that allowed while you watch a chat here; with it off, switch to another model."
  /// One line above the prompt box of a Free Models chat this iPhone can't run.
  static let trackingAskLine = "\(Brand.name) Free Models need tracking allowed on this iPhone while you watch this chat."
  static let trackingOffLine = "Tracking is off for \(Brand.name) on this iPhone, so \(Brand.name) Free Models can't run while you watch here. Allow it in Settings, or switch model."
  /// The version of the terms the sheet's text above states, sent with every
  /// answer a sheet saves. Its own number, not the server's newest: bump it
  /// only with a change to that text the server's terms version matches.
  static let sheetTermsVersion = 3
}

/// What is left today of an account's DAEX Free Models (`CloudFreeModelsUsage`):
/// one percentage for metered models, and when it is full again.
struct CloudFreeModelsUsage: Decodable, Equatable {
  /// 0 to 100.
  let leftPercent: Int
  /// Milliseconds since 1970.
  let resetsAt: Double

  var resetDate: Date { Date(timeIntervalSince1970: resetsAt / 1000) }

  /// As it is at `now`: an answer read before its reset reads as full again (`adeFreeUsageNow`).
  func at(_ now: Date) -> (leftPercent: Int, resets: Date) {
    now < resetDate ? (max(0, min(100, leftPercent)), resetDate) : (100, workAdeFreeNextReset(after: now))
  }
}

/// Why ADE Free Models are locked (`CloudFreeModelsLock`): the Free plan's
/// GitHub rule. A card saved with no charge (or a paid plan) unlocks them.
/// Every field is lenient: a reason this app doesn't know still reads as
/// locked, with the server's sentence.
struct CloudFreeModelsLock: Decodable, Equatable {
  /// `no_github`, `too_new`, `used`, `checking`, or one this app doesn't know.
  let reason: String
  /// `too_new`: when the GitHub account turns old enough (ms).
  let oldEnoughAt: Double?
  let githubLogin: String?
  /// A card saved with no charge unlocks them now (false only while `checking`).
  let canUnlockWithCard: Bool
  /// The server's one sentence.
  let sentence: String

  static let noGithub = "no_github"
  static let tooNew = "too_new"
  static let used = "used"
  static let checking = "checking"

  init(reason: String, oldEnoughAt: Double? = nil, githubLogin: String? = nil, canUnlockWithCard: Bool = true, sentence: String = "") {
    self.reason = reason
    self.oldEnoughAt = oldEnoughAt
    self.githubLogin = githubLogin
    self.canUnlockWithCard = canUnlockWithCard
    self.sentence = sentence
  }

  private enum CodingKeys: String, CodingKey { case reason, oldEnoughAt, githubLogin, canUnlockWithCard, sentence }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let reason = c.lenient(String.self, forKey: .reason).flatMap { nonEmptyTrimmed($0) } ?? "unknown"
    self.reason = reason
    oldEnoughAt = c.lenient(Double.self, forKey: .oldEnoughAt)
    githubLogin = c.lenient(String.self, forKey: .githubLogin)
    canUnlockWithCard = c.lenient(Bool.self, forKey: .canUnlockWithCard) ?? (reason != Self.checking)
    sentence = c.lenient(String.self, forKey: .sentence).flatMap { nonEmptyTrimmed($0) } ?? ""
  }

  var isChecking: Bool { reason == Self.checking }

  /// The sheet's title.
  var title: String { isChecking ? "Checking your GitHub account…" : "\(Brand.name) Free Models are locked" }

  /// What holds them: the server's sentence (`freeModelsLockSentence`)
  /// without its "add a card" part, which the phone says on its own line in
  /// words only (`cloudCardElsewhereLine`). An unknown reason shows the
  /// server's sentence.
  var reasonLine: String {
    let trimmedLogin = githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines)
    let atLogin = (trimmedLogin?.isEmpty == false) ? "@\(trimmedLogin!.replacingOccurrences(of: "^@", with: "", options: .regularExpression))" : nil
    switch reason {
    case Self.noGithub:
      return "To unlock these models, connect a GitHub account at least 30 days old."
    case Self.tooNew:
      let who = atLogin.map { "GitHub account \($0)" } ?? "Your GitHub account"
      if let oldEnoughAt {
        return "\(who) is under 30 days old, so \(Brand.name) Free Models unlock on \(cloudFreeGithubDay(oldEnoughAt)). Switch to another GitHub account to unlock now."
      }
      return "\(who) is under 30 days old, so \(Brand.name) Free Models unlock when it is 30 days old. Switch to another GitHub account to unlock now."
    case Self.used:
      let who = atLogin.map { "GitHub account \($0)" } ?? "This GitHub account"
      return "\(who) already unlocked \(Brand.name) Free Models on another \(Brand.name) account. Switch to a different GitHub account (at least 30 days old)."
    case Self.checking:
      return "\(Brand.name) Free Models unlock once that's done."
    default:
      let safe = sentence.isEmpty ? nil : cloudPhoneWords(sentence)
      return safe ?? "\(Brand.name) Free Models are locked for this account."
    }
  }

  /// The row's short second line in the picker.
  var rowLine: String {
    isChecking ? "Checking your GitHub account…" : "Locked"
  }

  /// One line for the chat that runs one (its next request is refused).
  var chatLine: String {
    isChecking ? "Checking your GitHub account…" : reasonLine
  }
}

/// Where a locked account unlocks: ADE on a computer or the web app. The
/// phone never names a card or links to one (App Store 3.1.1, as the rest of
/// the phone's plan copy), so this says where, not how.
let cloudCardElsewhereLine = "You can unlock them in \(Brand.name) on your computer."

/// The places a sponsored card can show (`CloudSponsoredFormat`), one per
/// account at a time. Each is display only: nothing of a card reaches the agent.
enum CloudSponsoredFormat: String, Equatable {
  /// A card under the finished reply.
  case belowReply = "below_reply"
  /// A one-row card docked above the prompt box: the latest reply's card.
  case abovePrompt = "above_prompt"
  /// One linked "Sponsored" sentence at the end of the finished reply.
  case inline

  /// Where it shows, as the one-time question says it.
  var placeSentence: String {
    switch self {
    case .belowReply: return "one sponsored card above the prompt box or under a finished reply"
    case .abovePrompt: return "one sponsored card above the prompt box"
    case .inline: return "one sponsored line at the end of a finished reply"
    }
  }
}

/// The app a card shows in (`CloudSponsoredSurface`): each surface and format is its own Gravity placement.
let cloudSponsoredSurface = "ios"

/// The renderer this app draws cards with (`CloudSponsoredRenderer`): `psp1`,
/// Gravity's native profile, drawn by its Swift SDK (`SpecAdView`). The
/// answer then carries Gravity's own ad (`CloudSponsoredAd.gravity`).
let cloudSponsoredRenderer = "psp1"

/// One card (`CloudSponsoredAd`). A card whose click link isn't Gravity's
/// never shows (`CloudSponsoredAdAnswer.shownAd`).
struct CloudSponsoredAd: Decodable, Equatable {
  let id: String
  let brand: String
  let title: String
  let text: String
  let cta: String?
  /// Gravity's tracked link (a redirect to the advertiser): the only link a card opens.
  let clickUrl: String
  /// Requested once, when at least half of the card is on screen.
  let impUrl: String?
  let test: Bool
  /// Gravity's own ad, for its renderer (`SpecAdView`): the design and the
  /// same tracked links. The card is then Gravity's design, and the renderer
  /// sends its view links itself. Nil from an older server, or when it is
  /// malformed or links anywhere but Gravity's own hosts: the card is then
  /// ADE's own, from the plain fields above.
  let gravity: AdResponse?

  init(id: String, brand: String, title: String, text: String, cta: String?, clickUrl: String, impUrl: String?, test: Bool, gravity: AdResponse? = nil) {
    self.id = id
    self.brand = brand
    self.title = title
    self.text = text
    self.cta = cta
    self.clickUrl = clickUrl
    self.impUrl = impUrl
    self.test = test
    self.gravity = gravity.flatMap(Self.checked)
  }

  private enum CodingKeys: String, CodingKey { case id, brand, title, text, cta, clickUrl, impUrl, test, gravity }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    brand = try c.decode(String.self, forKey: .brand)
    title = try c.decode(String.self, forKey: .title)
    text = c.lenient(String.self, forKey: .text) ?? ""
    cta = c.lenient(String.self, forKey: .cta).flatMap { nonEmptyTrimmed($0) }
    clickUrl = try c.decode(String.self, forKey: .clickUrl)
    impUrl = c.lenient(String.self, forKey: .impUrl)
    test = c.lenient(Bool.self, forKey: .test) ?? false
    gravity = c.lenient(AdResponse.self, forKey: .gravity).flatMap(Self.checked)
  }

  /// Gravity's ad only when the links its renderer follows are Gravity's own
  /// (`isGravityUrl`): the click link, and the view link when there is one.
  private static func checked(_ ad: AdResponse) -> AdResponse? {
    guard cloudGravityURL(ad.clickUrl) != nil else { return nil }
    if let impUrl = ad.impUrl, cloudGravityURL(impUrl) == nil { return nil }
    return ad
  }

  /// Gravity's `AdResponse` isn't Equatable: two of its ads are the same by their links.
  static func == (lhs: CloudSponsoredAd, rhs: CloudSponsoredAd) -> Bool {
    lhs.id == rhs.id && lhs.brand == rhs.brand && lhs.title == rhs.title && lhs.text == rhs.text
      && lhs.cta == rhs.cta && lhs.clickUrl == rhs.clickUrl && lhs.impUrl == rhs.impUrl && lhs.test == rhs.test
      && (lhs.gravity == nil) == (rhs.gravity == nil)
      && lhs.gravity?.clickUrl == rhs.gravity?.clickUrl && lhs.gravity?.impUrl == rhs.gravity?.impUrl
  }
}

/// Timed, routed, and sidebar card rules from `GET /cloud/account` (`CloudSponsoredCardRules`).
struct CloudSponsoredCardRules: Decodable, Equatable {
  struct Timed: Decodable, Equatable {
    let everyMinutes: Int
  }

  struct Routed: Decodable, Equatable {
    let gapMinutes: Int
    let parentChats: [String]
  }

  let timed: Timed?
  let routed: Routed?
  let activeMinutes: Int

  init(timed: Timed? = nil, routed: Routed? = nil, activeMinutes: Int = 5) {
    self.timed = timed
    self.routed = routed
    self.activeMinutes = activeMinutes
  }

  private enum CodingKeys: String, CodingKey { case timed, routed, activeMinutes }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    timed = c.lenient(Timed.self, forKey: .timed)
    routed = c.lenient(Routed.self, forKey: .routed)
    activeMinutes = max(1, c.lenient(Int.self, forKey: .activeMinutes) ?? 5)
  }
}

/// Which cloud lane a routed card backs (`CloudSponsoredRouted`).
struct CloudSponsoredRouted: Decodable, Equatable {
  let instanceId: String
  let laneName: String?
  let chatId: String

  private enum CodingKeys: String, CodingKey { case instanceId, laneName, chatId }

  init(instanceId: String, laneName: String?, chatId: String) {
    self.instanceId = instanceId
    self.laneName = laneName
    self.chatId = chatId
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    instanceId = try c.decode(String.self, forKey: .instanceId)
    laneName = c.lenient(String.self, forKey: .laneName)
    chatId = c.lenient(String.self, forKey: .chatId) ?? ""
  }
}

/// `POST /cloud/sponsored/ad`'s answer: a card, or why none (still a 200).
struct CloudSponsoredAdAnswer: Decodable, Equatable {
  let ad: CloudSponsoredAd?
  /// `off`, `plan`, `country`, `consent`, `not_cloud`, `limit`, `no_fill`, `unavailable`, `notice`, `no_turn`, `too_soon`, `needs_text`, `unverified`.
  let reason: String?
  /// Server-minted key for `phase: "timed"` or `phase: "routed"` cards.
  let key: String?
  /// How long to wait before asking again (ms).
  let retryInMs: Double?
  /// Routed lane metadata when `phase: "routed"` answered a card or `needs_text`.
  let routed: CloudSponsoredRouted?
  /// Whether a `phase: "routed"` or `phase: "timed"` proof counted on the server.
  let proved: Bool?

  static let unavailable = CloudSponsoredAdAnswer(ad: nil, reason: "unavailable")

  init(
    ad: CloudSponsoredAd?,
    reason: String?,
    key: String? = nil,
    retryInMs: Double? = nil,
    routed: CloudSponsoredRouted? = nil,
    proved: Bool? = nil
  ) {
    self.ad = ad
    self.reason = reason
    self.key = key
    self.retryInMs = retryInMs
    self.routed = routed
    self.proved = proved
  }

  private enum CodingKeys: String, CodingKey { case ad, reason, key, retryInMs, routed, proved }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ad = c.lenient(CloudSponsoredAd.self, forKey: .ad)
    reason = c.lenient(String.self, forKey: .reason)
    key = c.lenient(String.self, forKey: .key)
    retryInMs = c.lenient(Double.self, forKey: .retryInMs)
    routed = c.lenient(CloudSponsoredRouted.self, forKey: .routed)
    proved = c.lenient(Bool.self, forKey: .proved)
  }

  /// The card to show: only one whose click link is Gravity's own.
  var shownAd: CloudSponsoredAd? {
    guard let ad, cloudGravityURL(ad.clickUrl) != nil else { return nil }
    return ad
  }
}

/// The screen the card would show on, as Gravity wants it (`CloudSponsoredDevice`).
struct CloudSponsoredDevice: Encodable, Equatable {
  let type: String
  let os: String
  let osVersion: String?
  let ua: String?
  /// The App Tracking Transparency answer. The server sends Gravity the
  /// account's hashed email only when it is "authorized".
  let tracking: String?

  /// This iPhone or iPad. The user agent is the app's own plain one.
  @MainActor static var current: CloudSponsoredDevice {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    return CloudSponsoredDevice(
      type: UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "mobile",
      os: "ios",
      osVersion: UIDevice.current.systemVersion,
      ua: "\(Brand.name)-iOS/\(version ?? "0")",
      tracking: CloudSponsoredTracking.status
    )
  }
}

/// Apple's App Tracking Transparency for sponsored cards and Free Models. The
/// prompt shows once, only after its reason is on screen: right before the
/// first sponsored card is asked for in an ADE Cloud chat (the person already
/// said yes to sponsored cards), after Agree on the Free Models sheet, or from
/// a Free Models chat's Allow. A sponsored card is still asked for whatever the
/// answer: without "authorized" the server leaves the hashed email out of what
/// Gravity gets, and runs no Free Models call for a chat this iPhone watches.
enum CloudSponsoredTracking {
  static let authorized = "authorized"
  static let notDetermined = "not_determined"
  static let restricted = "restricted"

  @MainActor static var status: String { name(ATTrackingManager.trackingAuthorizationStatus) }

  /// Shows Apple's prompt when it has never been answered and the app is in
  /// front (the system ignores it otherwise); returns the answer as sent.
  @MainActor static func askOnce() async -> String {
    let current = ATTrackingManager.trackingAuthorizationStatus
    guard current == .notDetermined, UIApplication.shared.applicationState == .active else { return name(current) }
    return name(await ATTrackingManager.requestTrackingAuthorization())
  }

  private static func name(_ status: ATTrackingManager.AuthorizationStatus) -> String {
    switch status {
    case .authorized: return authorized
    case .denied: return "denied"
    case .restricted: return restricted
    case .notDetermined: return notDetermined
    @unknown default: return notDetermined
    }
  }
}

/// One message as an ad request sends it: the latest request and reply only.
/// A person's reaction to a card (`POST /cloud/sponsored/feedback`).
enum CloudSponsoredFeedback: String, Equatable {
  case thumbsUp = "thumbs_up"
  case thumbsDown = "thumbs_down"
}

/// A kept card as its hide names it: the chat it is kept under and the reply's turn (or the server's card key).
struct CloudSponsoredFeedbackTarget: Equatable {
  let chatId: String
  let turnId: String
}

struct CloudSponsoredMessage: Encodable, Equatable {
  let role: String
  let content: String
}

/// Gravity reads at most this much of each message (`CLOUD_SPONSORED_MESSAGE_MAX_CHARS`).
let cloudSponsoredMessageMaxChars = 4_000

/// Gravity's own hosts (`isGravityUrl`): a card's view and click links must be
/// on one of them, so a card can't send anyone, or this app's request,
/// anywhere else. The URL, or nil.
func cloudGravityURL(_ value: String?) -> URL? {
  guard let value, let url = URL(string: value), url.scheme?.lowercased() == "https",
        let host = url.host?.lowercased() else { return nil }
  let ok = ["trygravity.ai", "trygravity.com"].contains { host == $0 || host.hasSuffix(".\($0)") }
  return ok ? url : nil
}

// MARK: - The account server's routes (account token, no pin)

extension CloudServerClient {
  /// `confirmed`: a yes confirmed a second time (`CloudSponsoredState.confirmYes`); left out otherwise.
  /// `noticeSeen` (Pricing v3): the answer was given on the ads notice or the switch, so it counts as the notice seen.
  private struct ConsentBody: Encodable { let consent: String; let confirmed: Bool?; let noticeSeen: Bool? }
  private struct SeenBody: Encodable { let instanceId: String; let device: CloudSponsoredDevice }
  private struct HideBody: Encodable { let chatId: String; let turnId: String }
  private struct FeedbackBody: Encodable { let chatId: String; let turnId: String; let sentiment: String }
  /// `termsVersion` nil is left out: no sheet was shown with the answer.
  private struct FreeConsentBody: Encodable { let consent: String; let termsVersion: Int? }
  private struct FreeSeenBody: Encodable { let chatId: String; let device: CloudSponsoredDevice }
  private struct FreeSeenAnswer: Decodable { let ok: Bool }
  /// `POST /cloud/sponsored/started` (`CloudAdStartedRequest`).
  private struct StartedBody: Encodable {
    let instanceId: String
    let startId: String
    let chatId: String?
  }
  /// `POST /cloud/sponsored/sent` (`CloudAdSentRequest`); `instanceId` an explicit null for a chat on the person's own computer.
  private struct SentBody: Encodable {
    let instanceId: String?
    let phoneId: String?
    let chatId: String
    let messageId: String
    let cli: Bool

    private enum CodingKeys: String, CodingKey { case instanceId, phoneId, chatId, messageId, cli }

    func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(instanceId, forKey: .instanceId)
      try c.encodeIfPresent(phoneId, forKey: .phoneId)
      try c.encode(chatId, forKey: .chatId)
      try c.encode(messageId, forKey: .messageId)
      if cli { try c.encode(true, forKey: .cli) }
    }
  }
  private struct CloudSponsoredAdRequest: Encodable {
    /// The chat's ADE Cloud computer; null for an ADE Free Models chat on any other machine.
    let instanceId: String?
    /// Pricing v3: the cloud iPhone this chat holds (`cloudHeldPhoneId`); left out when none.
    let phoneId: String?
    let chatId: String
    let turnId: String
    let phase: String?
    let displayNow: Bool?
    let freeModels: Bool?
    let stopped: Bool?
    /// When the turn began (ms): a cloud iPhone that ended before it backs no card. Sent with or without a held
    /// phone, since the server may find the chat's ended phone itself.
    let turnStartedAt: Int64?
    let messages: [CloudSponsoredMessage]
    let device: CloudSponsoredDevice
    /// The format the card is drawn in (the fallback when the account's place isn't on screen).
    let format: String
    let surface: String
    /// Gravity's renderer the card is drawn with: the answer carries Gravity's own ad.
    let renderer: String

    private enum CodingKeys: String, CodingKey { case instanceId, phoneId, chatId, turnId, phase, displayNow, freeModels, stopped, turnStartedAt, messages, device, format, surface, renderer }

    /// `instanceId` is sent as an explicit null, not left out.
    func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(instanceId, forKey: .instanceId)
      try c.encodeIfPresent(phoneId, forKey: .phoneId)
      try c.encode(chatId, forKey: .chatId)
      try c.encode(turnId, forKey: .turnId)
      try c.encodeIfPresent(phase, forKey: .phase)
      try c.encodeIfPresent(displayNow, forKey: .displayNow)
      try c.encodeIfPresent(freeModels, forKey: .freeModels)
      try c.encodeIfPresent(stopped, forKey: .stopped)
      try c.encodeIfPresent(turnStartedAt, forKey: .turnStartedAt)
      try c.encode(messages, forKey: .messages)
      try c.encode(device, forKey: .device)
      try c.encode(format, forKey: .format)
      try c.encode(surface, forKey: .surface)
      try c.encode(renderer, forKey: .renderer)
    }
  }

  /// `PUT /cloud/sponsored/consent`: the account's answer, on every device at
  /// once. Answers the account's sponsored state as it is now.
  func setSponsoredConsent(_ consent: String, confirmed: Bool = false, noticeSeen: Bool = false) async throws -> CloudSponsoredState {
    let body = try JSONEncoder().encode(ConsentBody(consent: consent, confirmed: confirmed ? true : nil, noticeSeen: noticeSeen ? true : nil))
    return try decode(CloudSponsoredState.self, from: try await send("PUT", "cloud/sponsored/consent", body: body))
  }

  /// `POST /cloud/sponsored/seen`: a person has a chat or terminal of this ADE
  /// Cloud computer on screen. The server keeps it only for an account that said yes.
  func sponsoredSeen(instanceId: String, device: CloudSponsoredDevice) async throws {
    let body = try JSONEncoder().encode(SeenBody(instanceId: instanceId, device: device))
    _ = try await send("POST", "cloud/sponsored/seen", body: body)
  }

  /// `POST /cloud/sponsored/hide`: the person hid this reply's card (an
  /// account call; counted once per reply for the formats' A/B test).
  func sponsoredHide(chatId: String, turnId: String) async throws {
    _ = try await send("POST", "cloud/sponsored/hide", body: try JSONEncoder().encode(HideBody(chatId: chatId, turnId: turnId)))
  }

  /// `POST /cloud/sponsored/feedback`: the person's thumbs up or down on a kept
  /// card, named as a hide names it. The server reads the card from what it
  /// kept and forwards the reaction to Gravity (the key never leaves it).
  func sponsoredFeedback(chatId: String, turnId: String, sentiment: CloudSponsoredFeedback) async throws {
    _ = try await send("POST", "cloud/sponsored/feedback", body: try JSONEncoder().encode(FeedbackBody(chatId: chatId, turnId: turnId, sentiment: sentiment.rawValue)))
  }

  /// `POST /cloud/sponsored/ad`: one card for a turn (at send, prefetch, reply end, timed, or routed).
  func sponsoredAd(
    instanceId: String?,
    phoneId: String? = nil,
    chatId: String,
    turnId: String,
    phase: String? = nil,
    displayNow: Bool? = nil,
    freeModels: Bool? = nil,
    stopped: Bool = false,
    turnStartedAt: Date? = nil,
    messages: [CloudSponsoredMessage],
    device: CloudSponsoredDevice,
    format: CloudSponsoredFormat,
    cli: Bool = false
  ) async throws -> CloudSponsoredAdAnswer {
    let body = try JSONEncoder().encode(CloudSponsoredAdRequest(
      instanceId: instanceId,
      phoneId: phoneId,
      chatId: chatId,
      turnId: turnId,
      phase: phase,
      displayNow: phase == "send" && format == .abovePrompt ? displayNow : nil,
      freeModels: freeModels == true ? true : nil,
      stopped: stopped ? true : nil,
      turnStartedAt: turnStartedAt.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) },
      messages: cli ? [] : messages,
      device: device,
      format: cli ? "cli_top" : format.rawValue,
      surface: cloudSponsoredSurface,
      renderer: cloudSponsoredRenderer
    ))
    return try decode(CloudSponsoredAdAnswer.self, from: try await send("POST", "cloud/sponsored/ad", body: body))
  }

  /// `POST /cloud/sponsored/ad`: one card for a finished reply, in the
  /// format it will be drawn in. Asking again for the same turn answers the same card.
  func sponsoredAd(instanceId: String?, phoneId: String? = nil, chatId: String, turn: CloudSponsoredTurn, device: CloudSponsoredDevice, format: CloudSponsoredFormat, cli: Bool = false) async throws -> CloudSponsoredAdAnswer {
    try await sponsoredAd(
      instanceId: instanceId,
      phoneId: phoneId,
      chatId: chatId,
      turnId: turn.turnId,
      phase: nil,
      stopped: turn.stopped,
      turnStartedAt: turn.startedAt,
      messages: turn.messages,
      device: device,
      format: format,
      cli: cli
    )
  }

  /// `POST /cloud/sponsored/sent`: a person sent a message in a chat that uses
  /// DAEX Cloud (Pricing v3's proof). 404 while Pricing v3 doesn't reach the account.
  func sponsoredSent(instanceId: String?, phoneId: String?, chatId: String, messageId: String, cli: Bool = false) async throws {
    struct Receipt: Decodable { let reason: String? }
    let body = try JSONEncoder().encode(SentBody(instanceId: instanceId, phoneId: phoneId, chatId: chatId, messageId: messageId, cli: cli))
    for delay in [0, 500, 2_000] {
      if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
      let data = try await send("POST", "cloud/sponsored/sent", body: body)
      guard cli, try JSONDecoder().decode(Receipt.self, from: data).reason == "not_cloud" else { break }
    }
  }

  /// `POST /cloud/sponsored/started`: a person pressed Start, Wake or Try
  /// again on one of the account's cloud computers (Pricing v3's proof, sent
  /// before the start). 404 while Pricing v3 doesn't reach the account.
  func sponsoredStarted(instanceId: String, startId: String, chatId: String? = nil) async throws {
    let body = try JSONEncoder().encode(StartedBody(instanceId: instanceId, startId: startId, chatId: chatId))
    _ = try await send("POST", "cloud/sponsored/started", body: body)
  }

  /// `PUT /cloud/free-models/consent`: the account's answer to the ADE Free
  /// Models sheet, on every device at once. Answers the account's free models state.
  /// `termsVersion`: the version of the sheet's text shown with it, nil when none was.
  func setFreeModelsConsent(_ consent: String, termsVersion: Int?) async throws -> CloudFreeModelsState {
    let body = try JSONEncoder().encode(FreeConsentBody(consent: consent, termsVersion: termsVersion))
    return try decode(CloudFreeModelsState.self, from: try await send("PUT", "cloud/free-models/consent", body: body))
  }

  /// `POST /cloud/free-models/seen`: a person has this ADE Free Models chat on
  /// screen. The model runs only while someone does.
  func freeModelsSeen(chatId: String, device: CloudSponsoredDevice) async throws -> Bool {
    let body = try JSONEncoder().encode(FreeSeenBody(chatId: chatId, device: device))
    return try decode(FreeSeenAnswer.self, from: try await send("POST", "cloud/free-models/seen", body: body)).ok
  }
}

/// Saves the account's ADE Free Models answer and shows it everywhere at once:
/// the state the server answered, or the sentence to show when it didn't save.
/// `termsVersion`: `CloudFreeModelsState.sheetTermsVersion` when a sheet showed
/// its text with this answer; nil when none did (the Settings switch's off).
@MainActor
func cloudSaveFreeModelsConsent(_ consent: String, termsVersion: Int?) async -> Result<CloudFreeModelsState, CloudSponsoredSaveFailure> {
  let generation = AccountCloudStore.shared.generation
  guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
    return .failure(CloudSponsoredSaveFailure(message: "Sign in to \(Brand.name), then try again."))
  }
  guard generation == AccountCloudStore.shared.generation else {
    return .failure(CloudSponsoredSaveFailure(message: "You signed in to another account. Try again."))
  }
  do {
    let state = try await client.setFreeModelsConsent(consent, termsVersion: termsVersion)
    guard generation == AccountCloudStore.shared.generation else {
      return .failure(CloudSponsoredSaveFailure(message: "You signed in to another account. Try again."))
    }
    // A no deletes the account's viewer rows on the server.
    if !state.granted { CloudSponsoredStore.shared.forgetSeen() }
    AccountCloudStore.shared.noteFreeModels(state, generation: generation)
    return .success(state)
  } catch {
    cloudSponsoredLog.notice("free models consent save failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    // A refusal often means this app's copy is stale: read the account again so the next try asks right.
    if generation == AccountCloudStore.shared.generation {
      SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
    }
    switch error as? CloudServerClient.Failure {
    case .refused(_, let message, _), .server(_, .some(let message)):
      return .failure(CloudSponsoredSaveFailure(message: cloudPhoneWords(message) ?? "\(Brand.name) couldn't save that. Try again."))
    default:
      return .failure(CloudSponsoredSaveFailure(message: "\(Brand.name) couldn't save that. Try again."))
    }
  }
}

/// Saves the answer a DAEX Free Models sheet showed its text with
/// (`CloudFreeModelsState.sheetTermsVersion`): nil when it held, else the
/// sentence the sheet shows. A yes holds only when the server's state says yes.
@MainActor
func cloudSaveFreeModelsAnswer(_ consent: String) async -> String? {
  switch await cloudSaveFreeModelsConsent(consent, termsVersion: CloudFreeModelsState.sheetTermsVersion) {
  case .success(let state):
    if consent == CloudSponsoredState.granted, !state.granted { return "\(Brand.name) couldn't save that. Try again." }
    return nil
  case .failure(let failure):
    return failure.message
  }
}

/// Saves the account's answer and shows it everywhere at once: the state
/// the server answered, or the sentence to show when it didn't save.
@MainActor
func cloudSaveSponsoredConsent(_ consent: String, confirmed: Bool = false, since: Int? = nil, noticeSeen: Bool = false) async -> Result<CloudSponsoredState, CloudSponsoredSaveFailure> {
  // The answer belongs to the account that gave it (`since`: the one signed in when a confirm
  // opened): one signed in since doesn't take it.
  let generation = since ?? AccountCloudStore.shared.generation
  guard generation == AccountCloudStore.shared.generation else {
    return .failure(CloudSponsoredSaveFailure(message: "You signed in to another account. Try again."))
  }
  guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
    return .failure(CloudSponsoredSaveFailure(message: "Sign in to \(Brand.name), then try again."))
  }
  do {
    let state = try await client.setSponsoredConsent(consent, confirmed: confirmed, noticeSeen: noticeSeen)
    // A no deletes the account's viewer rows on the server.
    if !state.granted { CloudSponsoredStore.shared.forgetSeen() }
    AccountCloudStore.shared.noteSponsored(state, generation: generation)
    // Where Free's Small rule reaches the account, the answer may also have moved
    // Small's rate in the account's catalog (here, or abroad within a week of a
    // US look): read the account again so Small's hours show it. A read already
    // out may predate the answer, so it ends first and then the account is read.
    // Pricing v3: the server already moved the prices and the notice, so the
    // read ends before this returns: every price changes when the caller's
    // switch or notice settles.
    if generation == AccountCloudStore.shared.generation {
      if noticeSeen || AccountCloudStore.shared.account?.pricing != nil {
        await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
      } else if state.smallNeedsCards == true || state.smallOutsideUS {
        Task { await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances() }
      }
    }
    return .success(state)
  } catch {
    cloudSponsoredLog.notice("sponsored consent save failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    // A refusal often means this app's copy is stale (the answer changed on another device, or a
    // yes now needs the second confirm): read the account again so the next try asks right.
    if generation == AccountCloudStore.shared.generation {
      SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
    }
    switch error as? CloudServerClient.Failure {
    case .refused(_, let message, _), .server(_, .some(let message)):
      return .failure(CloudSponsoredSaveFailure(message: cloudPhoneWords(message) ?? "\(Brand.name) couldn't save that. Try again."))
    default:
      return .failure(CloudSponsoredSaveFailure(message: "\(Brand.name) couldn't save that. Try again."))
    }
  }
}

struct CloudSponsoredSaveFailure: Error {
  let message: String
}

// MARK: - This app run's sponsored state

/// What this app run knows about sponsored cards: one ask per chat turn, the
/// ads it answered, the cards the person hid, the one place on screen, and
/// when each computer was last said to be watched. Nothing here is the
/// truth about the account; that is `CloudPhoneAccount.sponsored`.
@MainActor
final class CloudSponsoredStore: ObservableObject {
  static let shared = CloudSponsoredStore()

  /// The app is in front (`UIApplication` active): nothing is asked or counted otherwise.
  @Published private(set) var appActive: Bool
  /// Apple's tracking answer for this app (`CloudSponsoredTracking`), read again
  /// whenever the app comes to the front (back from Settings, say) and after it asks.
  @Published private(set) var tracking: String
  /// The chat whose card is on screen now: at most one in the whole app
  /// (Gravity's rule, and ours). Nil: no sponsored card shows.
  @Published private(set) var holder: String?
  /// Cards answered this run, by `chatId:turnId`.
  @Published private(set) var ads: [String: CloudSponsoredAd] = [:]
  /// The format each turn's card was asked in: a card shows only in that
  /// format, since its placement (and the inline length limit) came with it.
  @Published private(set) var askedFormats: [String: CloudSponsoredFormat] = [:]
  /// Turns whose card the person hid this run.
  @Published private(set) var hiddenTurns: Set<String> = []
  /// Each card's thumbs up or down (by `turnKey`), one per card.
  @Published private(set) var reactions: [String: CloudSponsoredFeedback] = [:]
  /// Sponsored picks (`sponsored_pick` cards, by card id) folded with Not now this run.
  @Published private(set) var foldedPicks: Set<String> = []
  /// Replies that showed the notice that cards are on, by `chatId:turnId`:
  /// false while it shows, true once dismissed. That reply asks for no card:
  /// the notice holds its place.
  @Published private(set) var noticeTurns: [String: Bool] = [:]
  /// Pricing v3: this phone answered the ads notice; it hides at once, before the account is read again.
  @Published private(set) var adsNoticeAnswered = false

  func noteAdsNoticeAnswered() { adsNoticeAnswered = true }
  /// Pricing v3: the reply whose ad request went out while the notice was due
  /// (`Ads.noticeDue`). It shows the notice, also when that request failed;
  /// no later reply does. One per run.
  @Published private(set) var adsNoticeTurn: String?

  func noteAdsNoticeTurn(_ turnKey: String) {
    if adsNoticeTurn == nil { adsNoticeTurn = turnKey }
  }

  private static let answerLimit = 50
  private static let recentPhoneTTL: TimeInterval = 2 * 60 * 60
  private static let seenEvery: TimeInterval = 4 * 60
  private static let notCloudRetryDelays: [Duration] = [.seconds(2), .seconds(6), .seconds(12)]
  private var answers: [String: Task<CloudSponsoredAdAnswer, Never>] = [:]
  private var answerOrder: [String] = []
  private var notCloudRetryCounts: [String: Int] = [:]
  /// Turns whose `phase: "send"` request already ran (or is in flight).
  private var sentAsks: Set<String> = []
  /// Remember a terminal timed answer across dock task restarts and chat navigation.
  var stoppedTimedTurnByChat: [String: String] = [:]
  /// Send won the dock claim. X removes the card but reply-end still owes its proof.
  private(set) var displayedAtSend: Set<String> = []
  @Published private(set) var sendInFlight: Set<String> = []
  private var sendTasks: [String: Task<Void, Never>] = [:]
  /// Background `phase: "prefetch"` tasks deduplicated per turnKey (warms D1 only; never paints before `markTurnShown`).
  private var prefetchInFlight: Set<String> = []
  private var prefetchedTurns: Set<String> = []
  /// Recent live Cloud iPhone held per chat (2h TTL) so "Side chat v2" keeps its reply card if the phone ended just before reply completion.
  private var recentPhoneByChat: [String: (phoneId: String, at: Date)] = [:]
  /// Yielding holder (e.g., routed card): yields immediately when any primary chat card claims the window's one spot.
  private var holderYields = false
  /// Last user activity timestamp (for `activeMinutes` guard on timed/routed cards).
  private var lastActiveAt = Date()
  private var viewedAds: Set<String> = []
  private var lastSeenAt: [String: Date] = [:]
  /// The tracking answer each computer's viewer row last got: a changed
  /// answer (tracking turned off in Settings) is said at once, not after the interval.
  private var lastSeenTracking: [String: String] = [:]
  /// The seen request in flight per computer: the next one waits for it, so
  /// an older answer can never land after a newer one.
  private var seenInFlight: [String: Task<Void, Never>] = [:]
  /// The account was read again after a look that may have ended a lapse (`smallNeedsLook`): once per lapse.
  private var lookRefreshed = false
  /// Account changes this run: an ask that spans one publishes nothing.
  private var resetCount = 0
  private var observers: [NSObjectProtocol] = []
  /// The notice's save in flight: shown in two places at once, it is saved once.
  private var noticeSaving = false
  /// No cookies, no cache, no redirects: a view link is one plain GET to
  /// Gravity's own host, and a redirect elsewhere is never followed.
  private lazy var viewSession: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 10
    return URLSession(configuration: configuration, delegate: CloudSponsoredNoRedirects(), delegateQueue: nil)
  }()

  private init() {
    appActive = UIApplication.shared.applicationState == .active
    tracking = CloudSponsoredTracking.status
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { CloudSponsoredStore.shared.setAppActive(true) }
      },
      center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { CloudSponsoredStore.shared.setAppActive(false) }
      },
    ]
  }

  private func setAppActive(_ active: Bool) {
    if appActive != active { appActive = active }
    if active {
      lastActiveAt = Date()
      LastTouch.watch()
      refreshTracking()
    }
  }

  /// Apple's prompt, once and only when never answered (`CloudSponsoredTracking.askOnce`).
  /// Ask only with its reason on screen, or as a DAEX Free Model message is sent
  /// (Apple's own words give the reason there). A changed answer flips `tracking`, and the
  /// Free Models report sends it at once (`noteFreeModelsSeen` skips its wait on a change).
  func askTrackingOnce() async {
    _ = await CloudSponsoredTracking.askOnce()
    refreshTracking()
  }

  func refreshTracking() {
    let now = CloudSponsoredTracking.status
    if tracking != now { tracking = now }
  }

  /// Notes user activity (chat open, touch/scroll, message send, foregrounding) for `activeMinutes` checks.
  func noteUserActive() {
    lastActiveAt = Date()
    LastTouch.watch()
  }

  func personActiveWithin(seconds: TimeInterval) -> Bool {
    appActive && Date().timeIntervalSince(max(lastActiveAt, LastTouch.at)) <= seconds
  }

  func noteRecentPhone(chatId: String, phoneId: String) {
    recentPhoneByChat[chatId] = (phoneId, Date())
  }

  func recentPhoneId(chatId: String) -> String? {
    guard let entry = recentPhoneByChat[chatId] else { return nil }
    if Date().timeIntervalSince(entry.at) > Self.recentPhoneTTL {
      recentPhoneByChat[chatId] = nil
      return nil
    }
    return entry.phoneId
  }

  /// True once the visible reply-end confirmation ask has already been sent for `turnKey` this run.
  func hasConfirmedTurn(_ turnKey: String) -> Bool {
    answers[turnKey] != nil
  }

  /// The confirmed (`markTurnShown`) card for `turnKey` in `format`, or nil until this device claims it.
  func displayAd(for turnKey: String, format: CloudSponsoredFormat) -> CloudSponsoredAd? {
    guard !hiddenTurns.contains(turnKey), let confirmed = ads[turnKey], shows(turnKey: turnKey, in: format) else { return nil }
    return confirmed
  }

  /// Awaits any in-flight `phase: "send"` task for `turnKey` so `phase: "timed"` never races `ask:<turn>`.
  func waitForSend(turnKey: String) async {
    await sendTasks[turnKey]?.value
  }

  /// Fires `phase: "send"` once per turn as soon as a turn starts, warming D1 in parallel with the model.
  /// A visible dock can claim the turn at Send. Leave `answers` empty until reply-end records its proof.
  func sendTurnAdIfNeeded(
    instanceId: String?,
    sessionId: String,
    turnId: String,
    messages: [CloudSponsoredMessage],
    format: CloudSponsoredFormat,
    dockVisible: @escaping @MainActor () -> Bool = { false },
    pausedRecovery: Bool = false,
    cli: Bool = false
  ) {
    let key = Self.turnKey(chatId: sessionId, turnId: turnId)
    guard cli || !messages.isEmpty, !hiddenTurns.contains(key), !hasConfirmedTurn(key), sentAsks.insert(key).inserted else { return }
    // Keep warm-up format separate from `askedFormats` so a stopped `.inline` turn with no reply row can fall back to `.belowReply`.
    let resolvedFormat = askedFormats[key] ?? format
    sendInFlight.insert(key)
    let resets = resetCount
    let task = Task { @MainActor in
      defer {
        if resets == resetCount {
          sendInFlight.remove(key)
          sendTasks[key] = nil
        }
      }
      guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient(), resets == resetCount else { return }
      if pausedRecovery {
        // The first Send can arrive before the chat's first model call. Register its viewer first.
        await noteFreeModelsSeen(chatId: sessionId)
        await seenInFlight["free:\(sessionId)"]?.value
      }
      guard resets == resetCount else { return }
      let phoneId = await cloudPhoneIdForAd(sessionId: sessionId)
      guard resets == resetCount, !hiddenTurns.contains(key),
            !pausedRecovery || AccountCloudStore.shared.account?.freeModels?.granted == true else { return }
      let displayNow = resolvedFormat != .inline && dockVisible()
        && appActive && placeFree(forChat: sessionId) && noticeTurns[key] == nil
      do {
        let answer = try await client.sponsoredAd(
          instanceId: instanceId,
          phoneId: phoneId,
          chatId: sessionId,
          turnId: turnId,
          phase: "send",
          displayNow: displayNow ? true : nil,
          freeModels: pausedRecovery ? true : nil,
          messages: messages,
          device: .current,
          format: displayNow ? .abovePrompt : resolvedFormat,
          cli: cli
        )
        if displayNow, resets == resetCount, !hiddenTurns.contains(key),
           !pausedRecovery || AccountCloudStore.shared.account?.freeModels?.granted == true,
           let ad = answer.shownAd {
          displayedAtSend.insert(key)
          noteAsked(turnKey: key, format: .abovePrompt)
          ads[key] = ad
        }
      } catch {
        cloudSponsoredLog.notice("sponsored send ask failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        return
      }
      guard resets == resetCount else { return }
      if pausedRecovery,
         let freeModels = AccountCloudStore.shared.account?.freeModels,
         freeModels.throttle != nil || freeModels.hold != nil {
        SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
      }
    }
    sendTasks[key] = task
  }

  /// Quiet background turn-end pre-fetch (`phase: "prefetch"`): warms D1 without painting, writing proofs, or marking `shown_by`.
  func prefetchTurnAdIfNeeded(
    instanceId: String?,
    sessionId: String,
    turn: CloudSponsoredTurn,
    format: CloudSponsoredFormat
  ) {
    let key = Self.turnKey(chatId: sessionId, turnId: turn.turnId)
    let resolvedFormat = askedFormats[key] ?? format
    guard !turn.messages.isEmpty, ads[key] == nil, !prefetchedTurns.contains(key),
          !hiddenTurns.contains(key), prefetchInFlight.insert(key).inserted else { return }
    let resets = resetCount
    Task { @MainActor in
      defer {
        if resets == resetCount {
          prefetchInFlight.remove(key)
        }
      }
      guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient(), resets == resetCount else { return }
      let phoneId = await cloudPhoneIdForAd(sessionId: sessionId)
      guard resets == resetCount else { return }
      do {
        _ = try await client.sponsoredAd(
          instanceId: instanceId,
          phoneId: phoneId,
          chatId: sessionId,
          turnId: turn.turnId,
          phase: "prefetch",
          stopped: turn.stopped,
          turnStartedAt: turn.startedAt,
          messages: turn.messages,
          device: .current,
          format: resolvedFormat
        )
        guard resets == resetCount else { return }
        prefetchedTurns.insert(key)
      } catch {
        cloudSponsoredLog.notice("sponsored prefetch failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      }
    }
  }

  static func turnKey(chatId: String, turnId: String) -> String { "\(chatId):\(turnId)" }

  /// Asks the account server once per turn per run; a second ask answers the first's.
  func askAd(turnKey: String, ask: @escaping @MainActor () async -> CloudSponsoredAdAnswer) async -> CloudSponsoredAdAnswer {
    let task: Task<CloudSponsoredAdAnswer, Never>
    if let known = answers[turnKey] {
      task = known
    } else {
      task = Task { @MainActor in await ask() }
      answers[turnKey] = task
      answerOrder.append(turnKey)
      if answerOrder.count > Self.answerLimit {
        let oldest = answerOrder.removeFirst()
        answers[oldest] = nil
        askedFormats[oldest] = nil
        displayedAtSend.remove(oldest)
        ads[oldest] = nil
      }
    }
    let resets = resetCount
    let answer = await task.value
    // Another account signed in while this ask ran: its card is not theirs.
    guard resets == resetCount else { return .unavailable }
    // A Send card already owns this placement. Reply-end only supplies its proof.
    if !hiddenTurns.contains(turnKey), !displayedAtSend.contains(turnKey) {
      if let ad = answer.shownAd {
        if ads[turnKey] != ad { ads[turnKey] = ad }
      } else if let reason = answer.reason, reason != "unavailable" && reason != "not_cloud" {
        ads[turnKey] = nil
      }
    }
    // A failed ask (Gravity down, offline) is not the turn's answer: the
    // server freed the turn, so the next look asks again.
    if answer.reason == "unavailable", answers[turnKey] == task { forgetAnswer(turnKey: turnKey) }
    return answer
  }

  /// Progressive retry delays for a brand-new cloud chat whose copy is still uploading (`not_cloud`).
  func nextNotCloudRetryDelay(turnKey: String) -> Duration? {
    let count = notCloudRetryCounts[turnKey] ?? 0
    guard count < Self.notCloudRetryDelays.count else { return nil }
    notCloudRetryCounts[turnKey] = count + 1
    return Self.notCloudRetryDelays[count]
  }

  /// The format a turn's first ask uses; a later ask for that turn keeps it.
  func noteAsked(turnKey: String, format: CloudSponsoredFormat) {
    if askedFormats[turnKey] == nil { askedFormats[turnKey] = format }
  }

  /// Whether this turn's card may draw in `format`: asked in it, or never asked here (a fixture).
  func shows(turnKey: String, in format: CloudSponsoredFormat) -> Bool {
    (askedFormats[turnKey] ?? format) == format
  }

  func forgetAnswer(turnKey: String) {
    answers[turnKey] = nil
    answerOrder.removeAll { $0 == turnKey }
  }

  /// The person hid this reply's card. The server counts it once per reply,
  /// under the format it was asked in, for the formats' A/B test.
  func hide(chatId: String, turnId: String) {
    let key = Self.turnKey(chatId: chatId, turnId: turnId)
    guard !hiddenTurns.contains(key) else { return }
    hiddenTurns.insert(key)
    ads[key] = nil
    // The card goes at once; the report is retried a few times (the server counts a reply once).
    Task {
      for delay in [0, 5, 30] as [UInt64] {
        if delay > 0 { try? await Task.sleep(nanoseconds: delay * 1_000_000_000) }
        guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else { continue }
        do {
          try await client.sponsoredHide(chatId: chatId, turnId: turnId)
          return
        } catch {
          cloudSponsoredLog.notice("sponsored hide report failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        }
      }
    }
  }

  func reaction(chatId: String, turnId: String) -> CloudSponsoredFeedback? {
    reactions[Self.turnKey(chatId: chatId, turnId: turnId)]
  }

  /// The person's thumbs up or down on a card, once per card: kept at once (a
  /// thumbs down's card is hidden by its caller), then reported, retried a few
  /// times as a hide is (the server takes a card's first reaction only).
  func react(chatId: String, turnId: String, sentiment: CloudSponsoredFeedback) {
    let key = Self.turnKey(chatId: chatId, turnId: turnId)
    guard reactions[key] == nil else { return }
    reactions[key] = sentiment
    Task {
      for delay in [0, 5, 30] as [UInt64] {
        if delay > 0 { try? await Task.sleep(nanoseconds: delay * 1_000_000_000) }
        guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else { continue }
        do {
          try await client.sponsoredFeedback(chatId: chatId, turnId: turnId, sentiment: sentiment)
          return
        } catch {
          cloudSponsoredLog.notice("sponsored feedback report failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        }
      }
    }
  }

  /// The notice that cards are on shows under this reply.
  func showNotice(turnKey: String) {
    guard noticeTurns[turnKey] == nil else { return }
    // Shown only until the save makes it a yes: a reply or two a run, never many.
    noticeTurns[turnKey] = false
  }

  func dismissNotice(turnKey: String) {
    noticeTurns[turnKey] = true
  }

  /// The notice was on screen (a chat or Settings): saved once as the
  /// account's yes, so cards and free Small follow on every device. Not
  /// saved (offline, the person is now where cards don't start on): the
  /// account is read again, and the next reply tells or asks again.
  func noteNoticeShown() {
    guard !noticeSaving else { return }
    noticeSaving = true
    Task { @MainActor in
      if case .failure = await cloudSaveSponsoredConsent(CloudSponsoredState.notice) {
        SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
      }
      CloudSponsoredStore.shared.noticeSaving = false
    }
  }

  func setPickFolded(_ cardId: String, _ folded: Bool) {
    if folded { foldedPicks.insert(cardId) } else { foldedPicks.remove(cardId) }
  }

  /// Takes the one place for `slotId`; yields immediately if a workspace card replaces a yielding holder (routed card).
  @discardableResult
  func hold(_ slotId: String, yields: Bool = false) -> Bool {
    if holder == slotId {
      holderYields = yields
      return true
    }
    if holder != nil, !(holderYields && !yields) { return false }
    holder = slotId
    holderYields = yields
    return true
  }

  func release(_ slotId: String) {
    if holder == slotId {
      holder = nil
      holderYields = false
    }
  }

  /// The place id of a chat's card drawn away from its slot (the dock above
  /// the prompt box, the end of the reply). A chat's slot and its card are
  /// one unit: the slot still asks while its own card holds the place.
  static func placeId(sessionId: String, format: CloudSponsoredFormat) -> String {
    format == .belowReply ? sessionId : "\(sessionId)#\(format.rawValue)"
  }

  /// The one place is free for this chat: nobody holds it, one of the chat's own cards does,
  /// or (for non-yielding callers) the current holder yields.
  func placeFree(forChat sessionId: String, yields: Bool = false) -> Bool {
    guard let holder else { return true }
    if holder == sessionId || holder.hasPrefix("\(sessionId)#") { return true }
    return !yields && holderYields
  }

  /// Gravity's view link and its `ev=measured` link, once per card per run,
  /// only on Gravity's own host, as Gravity's own renderer sends them once
  /// half the card is on screen. Not delivered (offline, Gravity down): the
  /// next time half the card is on screen sends it again. Only for ADE's own
  /// card: Gravity's renderer sends a Gravity-drawn card's links itself
  /// (`WorkSponsoredGravityCard`).
  func noteViewed(_ ad: CloudSponsoredAd) {
    sendViewLink(for: ad, ev: nil)
    sendViewLink(for: ad, ev: "measured")
  }

  /// Gravity's `ev=viewable` link: half of ADE's own card stayed on screen,
  /// with the app active, for a full second (`viewableAfter`).
  func noteViewable(_ ad: CloudSponsoredAd) {
    sendViewLink(for: ad, ev: "viewable")
  }

  /// Gravity's viewability rule: half of the card on screen for a full second.
  static let viewableAfter: Duration = .seconds(1)

  private func sendViewLink(for ad: CloudSponsoredAd, ev: String?) {
    guard appActive, ad.gravity == nil, var url = cloudGravityURL(ad.impUrl) else { return }
    if let ev {
      // Named as ADE's own renderer, as Gravity's renderers name theirs.
      url.append(queryItems: [URLQueryItem(name: "ev", value: ev), URLQueryItem(name: "sdk", value: "ade-ios"), URLQueryItem(name: "sv", value: "1")])
    }
    let key = ev.map { "\(ad.id) \($0)" } ?? ad.id
    guard viewedAds.insert(key).inserted else { return }
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    let session = viewSession
    Task { @MainActor in
      do {
        let (_, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        // Delivered, or refused for good (a 4xx other than "too many"): never sent twice.
        if status > 0 && status < 500 && status != 429 { return }
        cloudSponsoredLog.notice("sponsored view not delivered status=\(status, privacy: .public)")
      } catch {
        cloudSponsoredLog.notice("sponsored view not delivered error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      }
      CloudSponsoredStore.shared.viewedAds.remove(key)
    }
  }

  /// Someone is watching this computer's chat or terminal: the Index may
  /// answer its agents. At most once per computer every few minutes, but at
  /// once when the tracking answer changed: the server picks what Gravity
  /// gets from the latest one, so a "no" must not wait out the interval.
  func noteSeen(instanceId: String) async {
    guard appActive else { return }
    let now = Date()
    let tracking = CloudSponsoredTracking.status
    if let last = lastSeenAt[instanceId], now.timeIntervalSince(last) < Self.seenEvery, lastSeenTracking[instanceId] == tracking { return }
    lastSeenAt[instanceId] = now
    let previous = seenInFlight[instanceId]
    let send = Task { @MainActor [self] in
      await previous?.value
      await sendSeen(instanceId: instanceId, at: now)
    }
    seenInFlight[instanceId] = send
    await send.value
    if seenInFlight[instanceId] == send { seenInFlight[instanceId] = nil }
  }

  private func sendSeen(instanceId: String, at now: Date) async {
    guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
      lastSeenAt[instanceId] = nil
      lastSeenTracking[instanceId] = nil
      return
    }
    // The answer as sent, read after any earlier report finished: the next
    // look compares against what the server actually got.
    let device = CloudSponsoredDevice.current
    lastSeenTracking[instanceId] = device.tracking
    do {
      try await client.sponsoredSeen(instanceId: instanceId, device: device)
      // A yes whose US looks lapsed: this look may make Small free again, so the account is read once after it.
      if AccountCloudStore.shared.account?.sponsored?.smallNeedsLook == true {
        if !lookRefreshed {
          lookRefreshed = true
          Task { @MainActor [weak self] in
            // A read already out may predate the look: it ends first, then the account is read.
            await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
            // That read failed (the lapse still shows): the next look reads again.
            if AccountCloudStore.shared.account?.sponsored?.smallNeedsLook == true { self?.lookRefreshed = false }
          }
        }
      } else {
        lookRefreshed = false
      }
    } catch {
      // Not said: the next look tries again instead of waiting out the interval.
      if lastSeenAt[instanceId] == now {
        lastSeenAt[instanceId] = nil
        lastSeenTracking[instanceId] = nil
      }
      cloudSponsoredLog.notice("sponsored seen failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  /// Someone is watching this ADE Free Models chat: the model runs only while
  /// they do. Same pacing as `noteSeen`, keyed by the chat. The key never
  /// meets a computer's id, so the two share the bookkeeping.
  func noteFreeModelsSeen(chatId: String) async {
    guard appActive else { return }
    let key = "free:\(chatId)"
    let now = Date()
    let tracking = CloudSponsoredTracking.status
    if let last = lastSeenAt[key], now.timeIntervalSince(last) < Self.seenEvery, lastSeenTracking[key] == tracking { return }
    lastSeenAt[key] = now
    let previous = seenInFlight[key]
    let send = Task { @MainActor [self] in
      await previous?.value
      await sendFreeModelsSeen(chatId: chatId, key: key, at: now)
    }
    seenInFlight[key] = send
    await send.value
    if seenInFlight[key] == send { seenInFlight[key] = nil }
  }

  private func sendFreeModelsSeen(chatId: String, key: String, at now: Date) async {
    guard lastSeenAt[key] == now else { return }
    guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
      guard lastSeenAt[key] == now else { return }
      lastSeenAt[key] = nil
      lastSeenTracking[key] = nil
      return
    }
    guard lastSeenAt[key] == now else { return }
    // The answer as it stands: Apple's question is asked only after its reason is on
    // screen (the consent sheet's Agree, the chat notice's Allow), never unexplained here.
    let device = CloudSponsoredDevice.current
    lastSeenTracking[key] = device.tracking
    do {
      let accepted = try await client.freeModelsSeen(chatId: chatId, device: device)
      // A 200 can still refuse this viewer. Retry on the next look and
      // check for a change to consent on another device.
      guard !accepted, lastSeenAt[key] == now else { return }
      lastSeenAt[key] = nil
      lastSeenTracking[key] = nil
      _ = await AccountCloudStore.shared.readAccountForPage(client)
    } catch {
      // Not said: the next look tries again instead of waiting out the interval.
      if lastSeenAt[key] == now {
        lastSeenAt[key] = nil
        lastSeenTracking[key] = nil
      }
      cloudSponsoredLog.notice("free models seen failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  static var seenInterval: TimeInterval { seenEvery }

  /// Another account signed in: nothing of the last one's cards stays.
  /// The person said no: the next yes reports their presence at once.
  func forgetSeen() {
    lastSeenAt = [:]
    lastSeenTracking = [:]
    lookRefreshed = false
  }

  func reset() {
    resetCount &+= 1
    for task in answers.values { task.cancel() }
    answers = [:]
    answerOrder = []
    notCloudRetryCounts = [:]
    for task in sendTasks.values { task.cancel() }
    sentAsks = []
    stoppedTimedTurnByChat = [:]
    displayedAtSend = []
    sendInFlight = []
    sendTasks = [:]
    prefetchInFlight = []
    prefetchedTurns = []
    recentPhoneByChat = [:]
    ads = [:]
    askedFormats = [:]
    hiddenTurns = []
    reactions = [:]
    foldedPicks = []
    noticeTurns = [:]
    adsNoticeAnswered = false
    adsNoticeTurn = nil
    holder = nil
    holderYields = false
    lastSeenAt = [:]
    lastSeenTracking = [:]
    seenInFlight = [:]
  }

  #if DEBUG
  /// Fixture screens only: a card for a turn, with no account server.
  func seedPreview(turnKey: String, ad: CloudSponsoredAd) {
    ads[turnKey] = ad
    answers[turnKey] = Task { CloudSponsoredAdAnswer(ad: ad, reason: nil) }
  }
  #endif
}

/// Refuses every redirect: the view link's GET ends at Gravity's own host.
private final class CloudSponsoredNoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
