import Foundation

/// A DAEX Cloud invite code in what someone typed or pasted (the desktop's
/// `parseCloudInviteCode`, `apps/account-directory/src/cloud/inviteCode.ts`):
/// the invite link, a `daex://`/`ade://` link, or the bare code, any case,
/// with spaces or dashes.
enum PendingInvite {
  private static let codeEntryName = "ade.pendingInvite.v1"
  private static let savedAtEntryName = "ade.pendingInvite.savedAt.v1"
  /// A code held this long without a sign-in is dropped (the desktop's `KEEP_MS`).
  private static let keepSeconds: TimeInterval = 30 * 24 * 60 * 60
  private static let alphabet = Set("23456789ABCDEFGHJKMNPQRSTUVWXYZ")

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

  static func code(from input: String) -> String? {
    var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.count <= 300 else { return nil }
    if let range = text.range(of: "invite/", options: .caseInsensitive) {
      text = String(text[range.upperBound...].prefix { $0 != "/" && $0 != "?" && $0 != "#" && !$0.isWhitespace })
    }
    let code = text.filter { !$0.isWhitespace && $0 != "-" }.uppercased()
    guard code.count == 8, code.allSatisfy({ alphabet.contains($0) }) else { return nil }
    return code
  }
}

/// DAEX Cloud invites: the account's summary, entering a code, and the code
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
    guard let outcome = await redeemCloudInviteWithAccount(code), outcome.reason != "rate_limited" else { return }
    // Signed out or another account meanwhile, or another invite held since: that one is kept, and this answer is not shown.
    guard AccountService.shared.isSignedIn, AccountService.shared.identity?.userId == signedInAs, pendingInviteCode == code else { return }
    pendingInviteCode = nil
    ProductAnalytics.shared.captureInvite(.codeEntered, outcome: outcome.ok ? "accepted_at_sign_in" : "refused_at_sign_in_\(outcome.reason ?? "unavailable")")
    signInInviteOutcome = outcome
  }

  /// Enters someone's invite (a pasted link, an `ade://` link or the bare
  /// code) for this account. Logs the funnel with no code in it.
  func redeemCloudInvite(_ code: String) async -> CloudPhoneInviteOutcome {
    // The account server first: an invite needs no computer.
    if let direct = await redeemCloudInviteWithAccount(code) {
      ProductAnalytics.shared.captureInvite(.codeEntered, outcome: direct.ok ? "accepted" : "refused_\(direct.reason ?? "unavailable")")
      if direct.ok { pendingInviteCode = nil }
      return direct
    }
    do {
      let outcome = try await cloudWrite("invite_redeem", args: ["code": code], as: CloudPhoneInviteOutcome.self)
      if outcome.ok { pendingInviteCode = nil }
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
