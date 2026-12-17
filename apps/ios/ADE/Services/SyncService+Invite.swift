import Combine
import Foundation

/// A DAEX Cloud code in what someone typed or pasted: a friend's invite or a
/// promo code from an ad (the desktop's `parseCloudCode`,
/// `apps/account-directory/src/cloud/inviteCode.ts`). The invite link, a
/// `daex://`/`ade://` link, a site link with `?code=`, or the bare code, any
/// case, with spaces or dashes. The shape alone decides the kind.
enum PendingInvite {
  private static let codeEntryName = "ade.pendingInvite.v1"
  private static let savedAtEntryName = "ade.pendingInvite.savedAt.v1"
  /// A code held this long without a sign-in is dropped (the desktop's `KEEP_MS`).
  private static let keepSeconds: TimeInterval = 30 * 24 * 60 * 60
  private static let alphabet = Set("23456789ABCDEFGHJKMNPQRSTUVWXYZ")
  private static let promoAlphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")

  /// A code a link just brought while signed out, so an open sign-in box fills
  /// itself. Never the box's own typing: that would put back an older half of it.
  @MainActor static let fromLink = PassthroughSubject<String, Never>()

  /// The held code, or nil when there is none or it is older than 30 days.
  static func load(defaults: UserDefaults = .standard) -> String? {
    guard let code = defaults.string(forKey: codeEntryName).flatMap({ Self.code(from: $0) }) else { return nil }
    let savedAt = defaults.double(forKey: savedAtEntryName)
    guard savedAt > 0, Date().timeIntervalSince1970 - savedAt <= keepSeconds else {
      save(nil, defaults: defaults)
      return nil
    }
    return code
  }

  static func save(_ code: String?, defaults: UserDefaults = .standard) {
    if let code {
      defaults.set(code, forKey: codeEntryName)
      defaults.set(Date().timeIntervalSince1970, forKey: savedAtEntryName)
    } else {
      defaults.removeObject(forKey: codeEntryName)
      defaults.removeObject(forKey: savedAtEntryName)
    }
  }

  /// Either kind of code, or nil when the text can't be one.
  static func code(from input: String) -> String? {
    var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.count <= 2_000 else { return nil }
    if let range = text.range(of: "invite/", options: .caseInsensitive) {
      text = String(text[range.upperBound...].prefix { $0 != "/" && $0 != "?" && $0 != "#" && !$0.isWhitespace })
    } else if let range = text.range(of: "[?&](code|invite)=", options: [.regularExpression, .caseInsensitive]) {
      let value = text[range.upperBound...].prefix { $0 != "&" && $0 != "#" && !$0.isWhitespace }
      guard let decoded = value.replacingOccurrences(of: "+", with: " ").removingPercentEncoding else { return nil }
      text = decoded
    }
    let code = text.filter { !$0.isWhitespace && $0 != "-" }.uppercased()
    if isInvite(code) { return code }
    guard (4...24).contains(code.count), code.allSatisfy({ promoAlphabet.contains($0) }) else { return nil }
    return code
  }

  private static func isInvite(_ code: String) -> Bool {
    code.count == 8 && code.allSatisfy { alphabet.contains($0) }
  }

  /// A code from `code(from:)` that is a promo code, not a friend's invite.
  static func isPromo(_ code: String) -> Bool { !isInvite(code) }
}

/// What a promo code gives a new account, before anyone signs in: the account
/// server's public `GET /invites/<CODE>` (the desktop's `lookUpPromoOffer`).
/// Sends nothing but the code.
enum PromoOffer: Equatable {
  case open(credits: String?, buys: String?)
  case closed
  case unavailable

  var reward: PromoRewardWords? {
    guard case .open(let credits, let buys) = self else { return nil }
    return PromoRewardWords(credits: credits, buys: buys, beforeSignIn: true)
  }

  private struct Answer: Decodable {
    struct Promo: Decodable {
      let credits: Int?
      let buys: String?
    }
    let promo: Promo?
  }

  static func lookUp(_ code: String) async -> PromoOffer {
    #if DEBUG
    // `-adePromoOffer <sentence>` at launch answers a 300-credit code, for previews with no server.
    if let buys = UserDefaults.standard.string(forKey: "adePromoOffer") { return .open(credits: "300", buys: buys) }
    #endif
    guard let baseURL = AccountConfig.directoryBaseURL else { return .unavailable }
    var request = URLRequest(url: baseURL.appendingPathComponent("invites").appendingPathComponent(code))
    request.timeoutInterval = 8
    guard let (data, response) = try? await URLSession.adeAccount.data(for: request), let http = response as? HTTPURLResponse else { return .unavailable }
    if http.statusCode == 404 { return .closed }
    guard http.statusCode == 200, let promo = (try? JSONDecoder().decode(Answer.self, from: data))?.promo else { return .unavailable }
    return .open(credits: promo.credits.map { $0.formatted(.number.locale(Locale(identifier: "en_US"))) }, buys: promo.buys)
  }
}

/// What this phone already said about an account's promo code, so "+300
/// credits" is said once, when it pays (the desktop's `promoNotices.ts`).
/// Keyed by the account's own invite code and the promo code; never an email.
enum PromoNotices {
  private static let entryName = "ade.promoNotices.v1"

  private static func all(_ defaults: UserDefaults) -> [String: String] {
    defaults.dictionary(forKey: entryName) as? [String: String] ?? [:]
  }

  /// An accepted code this phone has not yet seen pay.
  static func isWaiting(defaults: UserDefaults = .standard) -> Bool {
    all(defaults).values.contains("pending")
  }

  static func said(_ referral: CloudPhoneReferral, defaults: UserDefaults = .standard) -> String? {
    referral.promo.flatMap { all(defaults)["\(referral.code):\($0.code)"] }
  }

  static func note(_ referral: CloudPhoneReferral?, defaults: UserDefaults = .standard) {
    guard let referral, let promo = referral.promo else { return }
    var notes = all(defaults)
    notes["\(referral.code):\(promo.code)"] = promo.state
    defaults.set(notes, forKey: entryName)
  }
}

/// DAEX Cloud invites and promo codes: the account's summary, entering a code, and the code
/// held through sign-up.
@MainActor
extension SyncService {
  /// The account's invite summary: straight from the account server when
  /// signed in (no computer needed), else `cloud.read referral` through the
  /// connected computer. Nil without DAEX Cloud or when it can't be read.
  func readCloudReferral() async -> CloudPhoneReferral? {
    if let client = await cloudServerClient(), let referral = try? await client.referral() {
      return referral
    }
    guard cloudAvailable, cloudSupported else { return nil }
    return try? await cloudRead("referral", as: CloudPhoneReferral.self)
  }

  /// `POST /cloud/referrals/redeem` with the account: nil when there was no
  /// answer to read (signed out, offline, no DAEX Cloud), so a caller can try
  /// the computer or keep the code for later.
  private func redeemCloudInviteWithAccount(_ code: String) async -> CloudPhoneInviteOutcome? {
    guard let client = await cloudServerClient() else { return nil }
    do {
      return try await client.redeemInvite(code)
    } catch {
      // No DAEX Cloud, signed out or offline (`transport`) is expected. An
      // unreadable answer is a bug to see.
      if let failure = error as? CloudServerClient.Failure, failure == .noAccess || failure == .unauthorized || failure == .transport { return nil }
      CrashReporting.capture(error, context: ["area": "cloud.invite_redeem"])
      return nil
    }
  }

  /// The invite held at sign-in (`pendingInviteCode`: a `daex://invite` link,
  /// the sign-in sheet's box), entered right after sign-in. Publishes what
  /// happened (`signInInviteOutcome`) for the screens to say; the code is kept
  /// for the next launch only when the server gave no answer.
  func redeemPendingInviteAfterSignIn() async {
    guard let code = pendingInviteCode, AccountService.shared.isSignedIn else { return }
    let signedInAs = AccountService.shared.identity?.userId
    // No answer, or too many tries this minute: keep the code for the next launch.
    guard var outcome = await redeemCloudInviteWithAccount(code), outcome.reason != "rate_limited" else { return }
    // A promo code's amount shows at the account's own credit scale.
    if outcome.referral?.promo != nil { outcome.words = await cloudCreditWords() }
    // Signed out or another account meanwhile, or another invite held since: that one is kept, and this answer is not shown.
    guard AccountService.shared.isSignedIn, AccountService.shared.identity?.userId == signedInAs, pendingInviteCode == code else { return }
    pendingInviteCode = nil
    PromoNotices.note(outcome.referral)
    ProductAnalytics.shared.captureInvite(.codeEntered, outcome: outcome.ok ? "accepted_at_sign_in" : "refused_at_sign_in_\(outcome.reason ?? "unavailable")")
    signInInviteOutcome = outcome
  }

  /// Says once that a promo code accepted on this phone has paid (or can't),
  /// the next time the app comes to the front.
  func announcePromoCode() async {
    guard PromoNotices.isWaiting(), AccountService.shared.isSignedIn else { return }
    let signedInAs = AccountService.shared.identity?.userId
    guard let client = await cloudServerClient(), let account = try? await client.account() else { return }
    guard AccountService.shared.isSignedIn, AccountService.shared.identity?.userId == signedInAs else { return }
    guard let referral = account.referral, let promo = referral.promo, promo.state != "pending",
      PromoNotices.said(referral) == "pending" else { return }
    PromoNotices.note(referral)
    signInInviteOutcome = CloudPhoneInviteOutcome(ok: true, rewarded: nil, referral: referral, reason: nil, message: nil, words: CloudBalanceWords(account))
  }

  /// The account's credit scale, or nil when the account can't be read: the
  /// sentence then leaves the amount out.
  private func cloudCreditWords() async -> CloudBalanceWords? {
    if let account = AccountCloudStore.shared.account { return CloudBalanceWords(account) }
    guard let client = await cloudServerClient(), let account = try? await client.account() else { return nil }
    return CloudBalanceWords(account)
  }

  /// Enters a friend's invite (a pasted link, an `ade://` link or the bare
  /// code) or a promo code for this account. Logs the funnel with no code in it.
  func redeemCloudInvite(_ code: String) async -> CloudPhoneInviteOutcome {
    // The account server first: an invite needs no computer.
    if let direct = await redeemCloudInviteWithAccount(code) {
      ProductAnalytics.shared.captureInvite(.codeEntered, outcome: direct.ok ? "accepted" : "refused_\(direct.reason ?? "unavailable")")
      if direct.ok { pendingInviteCode = nil }
      PromoNotices.note(direct.referral)
      return direct
    }
    do {
      let outcome = try await cloudWrite("invite_redeem", args: ["code": code], as: CloudPhoneInviteOutcome.self)
      if outcome.ok { pendingInviteCode = nil }
      PromoNotices.note(outcome.referral)
      ProductAnalytics.shared.captureInvite(.codeEntered, outcome: outcome.ok ? "accepted" : "refused_\(outcome.reason ?? "unavailable")")
      return outcome
    } catch {
      ProductAnalytics.shared.captureInvite(.codeEntered, outcome: "refused_unavailable")
      return CloudPhoneInviteOutcome(ok: false, rewarded: nil, referral: nil, reason: "unavailable", message: "\(Brand.name) couldn't check that code. Try again in a moment.")
    }
  }
}

extension CloudPhoneInviteOutcome {
  /// The referral as it stands after an accepted invite: `rewarded` (both
  /// paid, also on a repeat of an invite paid earlier), `refused` (no credits
  /// on this account), or `pending` (paid when the first cloud chat runs).
  var rewardState: String {
    if rewarded == true { return "rewarded" }
    return referral?.referredState ?? "pending"
  }
}
