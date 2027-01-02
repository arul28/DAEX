import SwiftUI

// The ADE Cloud page's words and sizes: the lines under the hours, a
// computer's mark and line, the four sizes from the server's catalog, and
// the `cloud*` text helpers every card shares (the desktop's
// `cloudDashboardModel.ts` and `shared/cloudTiers.ts`).

/// One line under the hours on the hero: a warning in words, or bonus credits.
struct CloudHoursNote: Hashable {
  enum Tone: Hashable { case warn, lamp }
  let text: String
  let tone: Tone
}

/// The hero's lines under the hours: why the free plan has no hours (warnings,
/// in full), then the bonus credits.
@MainActor func cloudHoursNotes(_ account: CloudPhoneAccount) -> [CloudHoursNote] {
  let words = CloudBalanceWords(account)
  var notes: [CloudHoursNote] = []
  // The free plan's holds (another account's free plan here, the GitHub
  // rules) are Free only: on a paid plan they no longer apply.
  let onFree = account.freeRulesApply
  let freeRefused = onFree && account.freePlan?.state == "refused"
  if freeRefused {
    // The phone's own words: the server's sentence names a plan to get
    // (App Store 3.1.1, see `cloudPhoneWords`).
    notes.append(.init(text: "This computer already used another account's \(words.free), so the free plan has no \(words.unit) here.", tone: .warn))
  }
  if onFree, let line = cloudFreeGithubLine(account) {
    notes.append(.init(text: line, tone: .warn))
  } else if account.hours.state == "zero", !freeRefused {
    notes.append(.init(text: cloudOutOfCreditsLine(account), tone: .warn))
  }
  if let earned = account.earnedHours, earned.leftMilli > 0 {
    notes.append(.init(text: "+\(words.number(earned.leftMilli)) bonus \(words.unit). They never expire.", tone: .lamp))
  }
  return notes
}

/// At 0 credits with nothing held: what stops and what keeps working (the
/// desktop's "You're out of credits" banner, without its plan prices).
@MainActor func cloudOutOfCreditsLine(_ account: CloudPhoneAccount) -> String {
  let words = CloudBalanceWords(account)
  let lead = "You're out of \(words.unit)."
  if cloudSmallTierUsingHours(account) == nil {
    return "\(lead) Bigger computers are stopped until the plan renews. Small computers keep working."
  }
  if account.pricing?.ads.available == true {
    return "\(lead) Your cloud computers are stopped until the plan renews. Small computers are free while a chat with ads is in use."
  }
  return "\(lead) Your cloud computers are stopped until the plan renews."
}

/// Why the free plan's GitHub rules hold its hours, in the phone's own words:
/// facts only, no card or plan to get (App Store 3.1.1). The desktop offers
/// the card (no charge) that starts a new GitHub account's hours early.
func cloudFreeGithubLine(_ account: CloudPhoneAccount) -> String? {
  guard let github = account.freePlan?.github, let state = github.state else { return nil }
  let words = CloudBalanceWords(account)
  let trimmedLogin = github.githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines)
  let atLogin = (trimmedLogin?.isEmpty == false) ? "@\(trimmedLogin!.replacingOccurrences(of: "^@", with: "", options: .regularExpression))" : nil
  switch state {
  case "no_github":
    guard account.needsGitHubForFreeCredits else { return nil }
    return "Free cloud computers are available after GitHub verification."
  case "too_new":
    let who = atLogin.map { "GitHub account \($0)" } ?? "Your GitHub account"
    let refused = account.freePlan?.state == "refused"
    let switchHint = refused ? "" : " Switch to another GitHub account to start now."
    if let at = github.oldEnoughAt {
      return "\(who) is under 30 days old, so \(words.free) start on \(cloudFreeGithubDay(at)).\(switchHint)"
    }
    return "\(who) is under 30 days old, so \(words.free) start when it is 30 days old.\(switchHint)"
  case "used":
    let who = atLogin.map { "GitHub account \($0)" } ?? "This GitHub account"
    let refused = account.freePlan?.state == "refused"
    let switchHint = refused ? "" : " Switch to a different GitHub account (at least 30 days old)."
    return "\(who) already unlocked a free plan on another \(Brand.name) account, so the free plan has no \(words.unit) here.\(switchHint)"
  case "checking":
    return "\(Brand.name) couldn't check your GitHub account just now. It tries again in a few minutes."
  default:
    return nil
  }
}

/// The GitHub rule holds this Free account's credits: the hold, said where
/// the person tries to use ADE Cloud (a new cloud chat, a lane's state, a
/// refused send) instead of "out of credits". The card is named in words
/// only (`cloudCardElsewhereLine`): no button or link to payment from the
/// app. Nil on a paid plan and when nothing is held.
func cloudFreeGithubHoldLine(_ account: CloudPhoneAccount) -> String? {
  guard account.freeRulesApply, let github = account.freePlan?.github,
        let state = github.state, state != "ok", let line = cloudFreeGithubLine(account) else { return nil }
  guard state == "too_new", github.canUnlockWithCard != false else { return line }
  return "\(line) You can start them sooner from \(Brand.name) on your computer."
}

/// "December 13", in UTC like the server and the desktop, so every screen names the same day.
func cloudFreeGithubDay(_ ms: Double) -> String {
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US")
  formatter.timeZone = TimeZone(identifier: "UTC")
  formatter.dateFormat = "MMMM d"
  return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
}

/// Each plan's name inside a sentence (`CLOUD_PLAN_SENTENCE_NAMES`).
func cloudPlanSentenceName(_ id: String) -> String {
  switch id {
  case "free": return "the free plan"
  case "pro": return "Pro"
  case "max": return "Max"
  default: return "Plus"
  }
}

/// What a cheaper plan's limits freed and kept, in the server's words
/// (`planCleanupDoneSentence`); nil when it freed and kept nothing.
func cloudPlanCleanupDoneSentence(_ done: CloudPhoneAccount.PlanCleanupDone) -> String? {
  var parts: [String] = []
  if !done.freed.isEmpty {
    let list = done.freed.map(\.name).joined(separator: ", ")
    let these = done.freed.count == 1 ? "this computer" : "these computers"
    // Only a computer that held a lane keeps one: a computer made for no lane is simply gone.
    let lanesKept = done.freed.filter { $0.laneKept == true }.count
    let kept: String
    if lanesKept == 0 {
      kept = ""
    } else if lanesKept == done.freed.count {
      kept = " \(lanesKept == 1 ? "Its lane and chats stay" : "Their lanes and chats stay"); the next message to a lane makes a new computer."
    } else {
      kept = " \(lanesKept == 1 ? "The lane among them and its chats stay" : "The lanes among them and their chats stay"); the next message to a lane makes a new computer."
    }
    let how = done.freed.allSatisfy { $0.pushed != false } ? "saved each lane's work and removed" : "removed"
    parts.append("To fit \(cloudPlanSentenceName(done.planId)), \(Brand.name) \(how) \(these): \(list).\(kept)")
  }
  if !done.kept.isEmpty {
    parts.append("\(Brand.name) kept \(done.kept.map(\.name).joined(separator: ", ")), because \(Brand.name) couldn't save its lanes' work. Use it once so \(Brand.name) saves the work when it rests, delete it yourself, or pick again in \(Brand.name).")
  }
  return parts.isEmpty ? nil : parts.joined(separator: " ")
}

/// A cheaper plan's limits on the phone: the server's sentence, then what
/// holds until the person picks on the desktop (the phone can't pick). Nil
/// when there is nothing to say.
func cloudPlanCleanupMessage(_ cleanup: CloudPhoneAccount.PlanCleanup) -> String? {
  if let ids = cleanup.freeing?.instanceIds {
    return "\(Brand.name) is freeing \(ids.count == 1 ? "1 computer" : "\(ids.count) computers") you picked to fit \(cloudPlanSentenceName(cleanup.planId ?? "plus")). Their lanes and chats stay."
  }
  guard let sentence = cloudPhoneWords(cleanup.sentence) else { return nil }
  let when = cleanup.startsAt.map { "You move to \(cloudPlanSentenceName(cleanup.planId ?? "plus")) on \(cloudDate($0))." }
    ?? "\(Brand.name) can't make a new computer until you have fewer."
  return "\(sentence) \(when) \(Brand.name) deletes nothing on its own: delete computers, or pick the ones \(Brand.name) frees in the \(Brand.name) desktop app."
}

/// "in 1 day", "in 5 hours", "within the hour" (`inHowLong`).
func cloudInHowLong(_ at: Double, now: Double) -> String {
  let left = max(0, at - now)
  let hours = Int((left / 3_600_000).rounded())
  if hours < 1 { return "within the hour" }
  if hours < 20 { return "in \(hours) \(hours == 1 ? "hour" : "hours")" }
  let days = max(1, Int((left / 86_400_000).rounded()))
  return "in \(days) \(days == 1 ? "day" : "days")"
}

/// "deleted in 1 day", "deleted in 5 hours" (`idleCleanupWhen`).
func cloudIdleCleanupWhen(_ deletesAt: Double, now: Double) -> String {
  "deleted \(cloudInHowLong(deletesAt, now: now))"
}

/// A computer the idle cleanup is about to delete, in the desktop's words
/// (`CloudIdleDeletingBanner`): what goes and when, why, and what is kept and
/// what isn't. Nil for a computer it kept (`CloudIdleHeldWords`).
struct CloudIdleDeletingWords: Equatable {
  /// "pricing-page's computer", "Nova's computer" (a scout's), or the computer's name with no lane.
  let subject: String
  /// "in 1 day": the part of the title to see.
  let time: String
  let why: String
  /// How to keep it from a phone that can't manage the computer.
  let keepHint: String
  let kept: String
  /// What the delete loses, a line each. Empty for a scout's, and once every lane was read and none held an ignored file.
  let lost: [String]
  /// A big disk's lane computer: what it holds outside the lane's folder goes too (the last of `lost`).
  let losesOutsideLane: Bool

  init?(_ entry: CloudPhoneAccount.IdleCleanup, now: Double) {
    guard entry.held == nil else { return nil }
    let laneName = entry.laneName.flatMap { nonEmptyTrimmed($0) }
    let scoutName = entry.scout.map { $0.name ?? "Your \(Brand.botNoun)" }
    subject = (scoutName ?? laneName).map { "\($0)'s computer" } ?? entry.displayName
    keepHint = entry.scout.map { "Send \($0.name ?? "your \(Brand.botNoun)") a message to keep it." } ?? "Send a message in the lane to keep it."
    time = cloudInHowLong(entry.deletesAt, now: now)
    let date = cloudDate(entry.deletesAt)
    let rule = entry.idleDays.map {
      "Computers\(entry.usualDays != nil ? " with a disk this size" : "") go after \($0) days unused, so this one goes on \(date)."
    } ?? "It isn't used, so it goes on \(date)."
    why = entry.timersDontCount == true ? "\(rule) On Free, schedules don't count as use." : rule
    if entry.scout != nil {
      kept = "Its memory, skills and routines, in your \(Brand.name) account"
      self.lost = []
      losesOutsideLane = false
      return
    }
    let freeHardDelete = entry.deleteEvenIfUnsaved == true
    kept = freeHardDelete
      ? (laneName != nil
          ? "The lane, saved chats, and any work already saved in \(Brand.cloudName)"
          : "Any work already saved in \(Brand.cloudName)")
      : (laneName != nil
          ? "The lane, its chats, and its work that isn't on GitHub"
          : "Its work that isn't on GitHub")
    var lost: [String] = []
    if freeHardDelete {
      lost.append("Recent unpushed changes or unsaved chats if an automatic save couldn't finish on the Free plan.")
    }
    if let ignored = entry.ignoredFiles {
      if let list = cloudIgnoredFilesList(ignored) {
        lost.append("\(list) (git ignores \(ignored.paths.count + ignored.more == 1 ? "it" : "them"))")
      } else if ignored.incomplete == true {
        lost.append("Files git ignores, such as .env")
      }
      if ignored.incomplete == true { lost.append("There may be more: \(Brand.name) couldn't read every lane.") }
    } else {
      lost.append("Files git ignores, such as .env")
    }
    losesOutsideLane = laneName != nil && entry.bigDiskGb != nil
    if losesOutsideLane {
      lost.append("Anything outside the lane's folder, such as Docker volumes and virtual machines")
    }
    self.lost = lost
  }
}

/// The files git ignores as a list (`ignoredFilesList`): ".env, data.db and 3
/// more", "4 files"; nil when none were found.
func cloudIgnoredFilesList(_ ignored: CloudPhoneAccount.IdleCleanup.IgnoredFiles) -> String? {
  if ignored.paths.isEmpty { return ignored.more > 0 ? "\(ignored.more) \(ignored.more == 1 ? "file" : "files")" : nil }
  let shown = ignored.paths.joined(separator: ", ")
  return ignored.more > 0 ? "\(shown) and \(ignored.more) more" : shown
}

/// A computer the idle cleanup kept because it couldn't save its work
/// (ADE-223), in the words every surface uses (`idleHeldWords` in the account
/// server's contract). The server decides the kind; a missing or unknown one
/// reads as `open_once`. Nil for an entry that isn't held.
struct CloudIdleHeldWords: Equatable {
  static let kinds: Set<String> = ["too_large", "account_full", "staged_only", "submodule", "no_commit", "fix_named", "stop_agent", "none", "open_once"]
  static let confirmLabel = "Delete computer"

  let kind: String
  /// "web's computer", or the computer's name with no lane.
  let subject: String
  let hasLane: Bool
  /// Sentence 1: what happened.
  let title: String
  /// Sentence 2: what ends the hold, then the way out.
  let action: String
  /// "Why?": the rule, the reason, the files git ignores, the next check.
  let why: [String]
  let confirmTitle: String
  let confirmBody: String

  init?(_ entry: CloudPhoneAccount.IdleCleanup, now: Double) {
    guard let held = entry.held else { return nil }
    let laneName = entry.laneName.flatMap { nonEmptyTrimmed($0) }
    let kind = held.kind.flatMap { Self.kinds.contains($0) ? $0 : nil } ?? "open_once"
    let subject = laneName.map { "\($0)'s computer" } ?? entry.displayName
    self.kind = kind
    self.subject = subject
    hasLane = laneName != nil
    title = "\(Brand.name) didn't delete \(subject) because it couldn't save its work."
    action = Self.action(kind, hasLane: laneName != nil)

    let notSaved = "\(Brand.name) couldn't save this lane's work."
    var reason = held.reason.trimmingCharacters(in: .whitespacesAndNewlines)
    // Reasons stored before the rename open with the former name.
    for name in [Brand.name, Brand.formerName] {
      let prefix = "\(name) couldn't save this lane's work."
      if reason.hasPrefix(prefix) {
        reason = String(reason.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        break
      }
    }
    if let laneName, reason.hasPrefix("\(laneName): ") { reason = String(reason.dropFirst(laneName.count + 2)) }
    let ignored = entry.ignoredFiles
    let list = ignored.flatMap(cloudIgnoredFilesList)
    let missedLanes = ignored?.incomplete == true
    let ignoredLine: String?
    if let list {
      ignoredLine = "Files git ignores are never saved: \(list).\(missedLanes ? " \(Brand.name) couldn't read every lane, so there may be more." : "")"
    } else if missedLanes {
      // A read that missed a lane and found nothing doesn't mean there is nothing.
      ignoredLine = "Files git ignores, such as .env, are never saved. \(Brand.name) couldn't read every lane to list them."
    } else {
      ignoredLine = ignored == nil ? "Files git ignores, such as .env, are never saved." : nil
    }
    let whose = laneName != nil ? "lane's " : ""
    let when = cloudInHowLong(held.retryAt ?? entry.deletesAt, now: now)
    why = [
      entry.idleDays.map { "\(Brand.cloudName) deletes a computer\(entry.usualDays != nil ? " with a disk this size" : "") after \($0) days without use, and saves its \(whose)work first." }
        ?? "\(Brand.cloudName) deletes a computer that isn't used, and saves its \(whose)work first.",
      reason.isEmpty ? notSaved : reason,
    ] + (ignoredLine.map { [$0] } ?? []) + [
      kind == "none" ? "\(Brand.name) tries again by itself \(when)." : "\(Brand.name) checks again \(when).",
    ]

    let lost = list ?? (ignored == nil || missedLanes ? "such as .env" : nil)
    confirmTitle = "Delete \(subject) without saving its work?"
    if laneName != nil {
      let branch = entry.branch.flatMap { nonEmptyTrimmed($0) } ?? "the lane's branch"
      confirmBody = "You permanently lose changes you haven't pushed to \(branch)\(lost.map { ", and files git ignores (\($0))" } ?? ""). The lane and its chats stay."
    } else {
      confirmBody = "You permanently lose any unpushed work\(lost.map { ", with files git ignores (\($0))" } ?? "")."
    }
  }

  /// The toast after "Delete anyway" worked.
  var deletedTitle: String { "Deleted \(subject)." }
  var deletedDetail: String? { hasLane ? "The lane and its chats stay. Your next message makes a new computer." : nil }

  private static func action(_ kind: String, hasLane: Bool) -> String {
    switch kind {
    case "too_large": return "Push its work to the repository, or delete it anyway."
    case "account_full": return "Push or delete other lanes you don't need, or delete it anyway."
    case "staged_only": return "Open the lane and commit or unstage its staged changes, or delete it anyway."
    case "submodule": return "Open the lane and push the changes in its submodule, or delete it anyway."
    case "no_commit": return "Open the lane and make its first commit, or delete it anyway."
    case "fix_named": return "Open the lane and fix what Why? names, or delete it anyway."
    case "stop_agent": return "Open the lane and stop its agent, or delete it anyway."
    case "none": return "Delete it anyway, or keep it."
    default:
      return hasLane
        ? "Open the lane once so \(Brand.name) can save its work, or delete it anyway."
        : "Use it once so \(Brand.name) can save its work, or delete it anyway."
    }
  }
}

/// Why timed wake-ups were cancelled and how they come back
/// (`timedWakesCancelledSentence`), in the phone's own words: what the person
/// can do that isn't a purchase (App Store 3.1.1). `resetsAt` is when the
/// hours reset, when the account says.
func cloudTimedWakesCancelledSentence(_ notice: CloudPhoneAccount.TimedWakesCancelled, resetsAt: Double?, words: CloudBalanceWords) -> String {
  let what = notice.count == 1 ? "A timed wake-up" : "\(notice.count) timed wake-ups"
  let head = "\(what) on your \(Brand.cloudName) computers won't run (a chat's scheduled wake-up or an automation's schedule)"
  let after = "each computer sets its next timed wake-up again the next time it runs."
  if notice.reason == "over_plan_disk" {
    return "\(head), because your computers hold more disk than the free plan has, so they can't wake. Once you delete a computer, \(after)"
  }
  let reset = resetsAt.map { "When your \(words.unit) reset on \(cloudDate($0))" } ?? "When your \(words.unit) reset"
  return "\(head), because you're out of \(words.cloudUnit), so your computers can't wake. \(reset), \(after)"
}

/// The iPhone never points at a purchase (App Store 3.1.1/3.1.3): a server
/// message keeps only its sentences that don't mention one (getting a plan,
/// a paid plan, picking a plan, upgrading, adding or buying hours, extra
/// hours, credits or disk). A
/// plan named as a fact ("Plus allows 40 GB") stays. Nil when nothing is left.
func cloudPhoneWords(_ message: String?) -> String? {
  guard let message else { return nil }
  // Preserve the non-billing GitHub remedy when a server refusal offers
  // "Connect GitHub or add a card …" before stripping purchase sentences.
  let rewritten = message.replacingOccurrences(
    of: #"(switch to [^.,!?]*github account),?\s+or add a card(?:\s*\(no charge\))?"#,
    with: "$1",
    options: [.regularExpression, .caseInsensitive]
  ).replacingOccurrences(
    of: #"(connect github),?\s+or add a card(?:\s*\(no charge\))?"#,
    with: "$1",
    options: [.regularExpression, .caseInsensitive]
  ).replacingOccurrences(
    of: #",?\s+or a payment card"#,
    with: "",
    options: [.regularExpression, .caseInsensitive]
  )
  let purchase = [
    "get plus", "get pro", "get max", "get a paid plan", "paid plan",
    "pick a plan", "pick a bigger plan", "bigger plan", "choose a plan",
    "move to plus", "move to pro", "move to max",
    "switch to plus", "switch to pro", "switch to max",
    "upgrade", "add hours", "add credits", "top up your credits", "get more credits",
    "add a card", "update your card", "payment card", "payment method",
    "buy", "subscribe", "manage billing",
    "extra hours", "extra credits", "extra disk",
    "see plans", "settings › daex cloud › plans", "settings › ade cloud › plans", "› plans",
  ]
  let planPromptPattern = #"\b(pick|choose|move to|switch to)\b[^.!?]*\bplan\b|\bget\s+(?:a\s+)?(?:new|paid|bigger|higher|plus|pro|max)\b[^.!?]*\bplan\b"#
  var kept: [String] = []
  rewritten.enumerateSubstrings(in: rewritten.startIndex..., options: .bySentences) { sentence, _, _, _ in
    guard let sentence = sentence?.trimmingCharacters(in: .whitespacesAndNewlines), !sentence.isEmpty else { return }
    let lower = sentence.lowercased()
    let hasPurchasePhrase = purchase.contains(where: lower.contains)
      || lower.range(of: planPromptPattern, options: .regularExpression) != nil
    if !hasPurchasePhrase { kept.append(sentence) }
  }
  return kept.isEmpty ? nil : kept.joined(separator: " ")
}

/// One mark at most, so the name keeps its room: the idle cleanup's warning,
/// no lane, then unused, then safe to delete.
func cloudMachineMark(_ machine: CloudPhoneMachine, idle: CloudPhoneAccount.IdleCleanup? = nil, now: Date) -> (text: String, tone: ADEKitTone)? {
  if let idle {
    if idle.held != nil { return ("Not deleted", .warn) }
    let when = cloudIdleCleanupWhen(idle.deletesAt, now: now.timeIntervalSince1970 * 1000)
    return (when.prefix(1).uppercased() + when.dropFirst(), .warn)
  }
  if machine.isBorrowed { return ("Borrowed", .accent) }
  if machine.noLane { return ("No lane", .neutral) }
  if cloudMachineOld(machine, now: now) { return ("Unused", .warn) }
  if machine.laneWork?.prState == "merged", machine.laneWork?.unpushed == false { return ("Safe to delete", .ok) }
  return nil
}

/// Not used for 14 days (or, never used, made 14 days ago).
func cloudMachineOld(_ machine: CloudPhoneMachine, now: Date) -> Bool {
  let nowMs = now.timeIntervalSince1970 * 1000
  let fourteenDays: Double = 14 * 86_400_000
  if let last = machine.lastActiveAtMs { return nowMs - last >= fourteenDays }
  if let made = machine.createdAtMs { return nowMs - made >= fourteenDays }
  return false
}

/// "Small · Never uses hours" ("Small · Uses no credits"), "Large · Full
/// computer" (the last run sits under the state). No multiplier and no disk:
/// hours are time on a size, and disk shows only on a computer whose disk is
/// nearly full.
func cloudMachineLine(_ machine: CloudPhoneMachine, tier: CloudPhoneTier?, now: Date, words: CloudBalanceWords) -> String {
  // A Mac has one shape and no tier: "Mac · 6 CPU · 8 GB".
  if machine.isMac {
    guard let resources = machine.resources else { return "Mac" }
    return "Mac · \(resources.cpu) CPU · \(cloudGbText(resources.memoryGb)) GB"
  }
  guard let tier else { return machine.size ?? "" }
  if !tier.usesHours { return "\(tier.label) · \(words.smallNever)" }
  return tier.full && tier.isTier ? "\(tier.label) · Full computer" : tier.label
}

func cloudLastRun(_ machine: CloudPhoneMachine, now: Date) -> String {
  if machine.isAwake { return "Running now" }
  // A Mac on its way: its state word says it (the sentence is on its page).
  if let phase = machine.macPhase, phase != .stopped { return "" }
  guard let last = machine.lastActiveAtMs else { return machine.resources == nil ? "" : "Not used yet" }
  return "Ran \(cloudAgo(last, now: now))"
}

func cloudStateTone(_ machine: CloudPhoneMachine) -> ADEKitTone {
  if machine.unavailable != nil, !machine.isAwake { return .warn }
  if machine.signedOut { return .warn }
  if let phase = machine.macPhase { return phase.tone }
  if machine.isAwake { return .ok }
  if machine.isMoving { return .warn }
  if machine.isAsleep { return .neutral }
  return .crit
}

// MARK: - Sizes and words

/// One Linux size from the server's catalog (`cloudAllSizes`): how fast it
/// uses hours is the catalog's, never a number here.
/// Hours show as time on a size ("20 h on a Large"), never as a multiplier.
struct CloudPhoneTier: Identifiable, Equatable {
  /// Its key: the tier (`small`), else the shape id (`c-4x16`).
  let id: String
  /// "Medium"; "Standard 4 CPU, 16 GB" for a size with no tier.
  let label: String
  /// `default` (a standard computer) or `vm` (a full one).
  let type: String
  let cpu: Int
  let memoryGb: Double
  var multiplierMilli: Int
  let diskMaxGb: Double?
  /// Pricing v3: the ad price (`adMultiplierMilli`); nil while Pricing v3 doesn't reach the account.
  var adMultiplierMilli: Int? = nil
  /// The server's own id for the shape (`c-4x8`); nil from an older server.
  var shapeId: String? = nil
  /// The catalog lists it for a new computer or a change. False: only computers that already have it show it.
  var offered = true

  /// One of the four named sizes.
  var isTier: Bool { cloudPhoneTierLabel(id: id) != nil }
  var kind: CloudSizeKind { full ? .full : .standard }
  /// "Medium"; "4 CPU, 16 GB" for a size with no tier, where there is no room for its kind.
  var shortLabel: String { isTier ? label : "\(cpu) CPU, \(cloudGbText(memoryGb)) GB" }
  /// Beside its CPU and memory, where nothing else says its kind: "Medium"; "Standard" for a size with no tier.
  var nameBesideShape: String { isTier ? label : kind.label }
  /// Beside its CPU and memory in a list that already says the kind: "Medium"; nil for a size with no tier.
  var tierName: String? { isTier ? label : nil }

  /// The full and ad price, for `CloudAdPriceWords.rate`. Without an ad price both are the full one.
  var ratePair: CloudRatePair { CloudRatePair(fullMilli: multiplierMilli, adMilli: adMultiplierMilli ?? multiplierMilli) }

  /// This size at the rate the account pays now (Pricing v3), as the
  /// desktop's size table counts "Left at this size": the ad price while ads
  /// are offered here and on, else the full price. An ad price of 0 (Free's
  /// Small with ads) uses no credits: "Unlimited". Without `pricing`, as today.
  /// Every "left on it" line and size list counts time with it.
  func atPriceNow(_ pricing: CloudPricingState?) -> CloudPhoneTier {
    guard let pricing, pricing.ads.available, pricing.ads.on, let ad = adMultiplierMilli, ad != multiplierMilli else { return self }
    return atRate(ad)
  }

  /// This size uses credits at its full price, and `now` (its price now) is
  /// free only through ads: never "Unlimited", since a wake with no message
  /// pays the full price.
  func isFreeOnlyWithAds(now: CloudPhoneTier) -> Bool {
    usesHours && !now.usesHours && adMultiplierMilli == 0
  }

  /// One computer of this size at the rate the server says it pays now
  /// (`pricing.computers[].rateMilli`): a computer kept at the full price
  /// while ads are on counts its time at the full price. With no row for it,
  /// the size's price now (`atPriceNow`).
  func atComputerPriceNow(_ pricing: CloudPricingState?, instanceId: String?) -> CloudPhoneTier {
    if let listed = pricing?.computer(instanceId) { return atRate(listed.rateMilli) }
    return atPriceNow(pricing)
  }

  private func atRate(_ milli: Int) -> CloudPhoneTier {
    var tier = self
    tier.multiplierMilli = max(0, milli)
    return tier
  }

  /// Small on a Pricing v2 server: it never uses hours (`multiplierMilli` 0),
  /// unless the account's catalog rates it (Free, sponsored cards off).
  var usesHours: Bool { multiplierMilli > 0 }
  var full: Bool { type == "vm" }
  /// "a Medium", "an X-Large".
  var withArticle: String { "\(cloudSizeArticle(label)) \(label)\(isTier ? "" : " computer")" }

  /// An SF Symbol for the size, only where a native menu item draws the
  /// icon (it takes no SwiftUI view). Everywhere else: `CloudSizeIcon`.
  var symbol: String {
    switch id {
    case "small": return "square"
    case "medium": return "square.split.2x1"
    case "large": return "square.grid.2x2"
    case "xlarge": return "square.grid.3x3"
    default: return full ? "square.grid.3x3" : "square.split.2x2"
    }
  }

  /// "2 CPU", "4 GB memory". No disk: each size's disk maximum is a
  /// backstop, never a number the person plans around.
  var specs: [String] {
    ["\(cpu) CPU", "\(cloudGbText(memoryGb)) GB memory"]
  }

  var runs: String {
    switch id {
    case "small": return "Agents, builds and tests"
    case "medium": return "Bigger builds and test suites"
    case "large": return "Docker and the Android emulator"
    default: return full ? "Docker, Android and heavy builds" : "Builds and tests that need more memory"
    }
  }

  /// What this size does with the account's hours, as time: "Never uses
  /// your hours" on Small, else "Your hours last 20 h on it" (nil
  /// `leftMilli`: the account wasn't read, "Uses your hours"). Credits say
  /// the same in theirs (`CloudBalanceWords`).
  func hoursLine(leftMilli: Int?, words: CloudBalanceWords) -> String {
    guard usesHours else { return words.neverUsesYours }
    guard let leftMilli else { return words.uses(self) }
    return "Your \(words.unit) last \(hoursLeftLabel(leftMilli)) on it"
  }

  /// How long `leftMilli` hours last at this size (`cloudTierHoursAt`): rounded
  /// down, to a tenth under 10 h and to whole hours from 10 up: "7.5 h", "57 h".
  /// "Unlimited" on a size that never uses hours.
  func hoursLeftLabel(_ leftMilli: Int) -> String {
    guard usesHours else { return "Unlimited" }
    let hours = Double(max(0, leftMilli)) / Double(max(1, multiplierMilli))
    let shown = hours >= 10 ? hours.rounded(.down) : (hours * 10).rounded(.down) / 10
    return "\(shown.formatted(.number.precision(.fractionLength(0...1)).grouping(.never)))\u{00A0}h"
  }
}

func cloudPlanLabel(_ id: String) -> String {
  switch id {
  case "free": return "Free"
  case "pro": return "Pro"
  case "max": return "Max"
  default: return "Plus"
  }
}

/// "Free plan", "Plus plan", "Pro plan" (`planName`).
func cloudPlanName(_ account: CloudPhoneAccount) -> String {
  "\(cloudPlanLabel(account.currentPlanId)) plan"
}

/// Hours from thousandths, as the desktop writes them (`formatCloudHours`):
/// "1,600", "299.8", "42.5". Whole hours plainly, anything else to the tenth,
/// rounded down at every size, so 299.8 left never reads "299" or "300".
func cloudHours(_ milli: Int) -> String {
  let tenths = max(0, milli) / 100
  let shown = Double(tenths) / 10
  return shown.formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))
}

/// "a" or "an" before a size's name: "a Medium", "an X-Large" (said "ex").
func cloudSizeArticle(_ label: String) -> String {
  guard let first = label.uppercased().first else { return "a" }
  return "AEIOUX".contains(first) ? "an" : "a"
}

/// This account's Small size when it uses hours, or nil when Small is
/// unlimited (`cloudSmallRateMilli`). Small uses hours only on Free with
/// sponsored cards off while the server's `smallNeedsCards` rule is on: the
/// account's catalog then rates it above 0. Read the catalog, never assume 0.
@MainActor func cloudSmallTierUsingHours(_ account: CloudPhoneAccount) -> CloudPhoneTier? {
  guard let small = cloudPhoneTiers(account.catalog).first(where: { $0.id == "small" }), small.usesHours else { return nil }
  // Pricing v3: Free's Small is free at the ad price, while ads are on here.
  if let pricing = cloudPricing(), pricing.ads.available, pricing.ads.on, small.adMultiplierMilli == 0 { return nil }
  return small
}

/// What costs nothing on the plan (`planCardModel.ts` on the desktop and the
/// website): Small on paid plans; on Free only with ads on, and not at all
/// where there are none.
@MainActor func cloudAlwaysFree(_ account: CloudPhoneAccount) -> String {
  let small = "unlimited Small Linux hours"
  let now = AccountCloudStore.shared.account ?? account
  if now.currentPlanId != "free" || now.catalog?.freeSmallMilli == 0 { return small }
  if let pricing = cloudPricing() {
    return pricing.ads.available ? "\(small), with ads on" : "\(Brand.name) on your own computers"
  }
  guard let sponsored = now.sponsored else { return small }
  return sponsored.smallOutsideUS ? "\(Brand.name) on your own computers" : "\(small), with sponsored cards on"
}

/// The small print beside the Small offer (`CLOUD_SMALL_FAIR_USE_SENTENCE`).
let cloudSmallFairUseSentence = "Small computers are for your own work and fall under fair use."

// MARK: - Credits

/// ADE Cloud's one balance, in credits (`CloudPhoneAccount.credits`): a
/// Medium computer uses one an hour, and the ADE Cloud iPhone draws from it
/// too. The numbers are thousandths. Every word for it comes from here,
/// never from where it is shown.
struct CloudBalanceWords: Equatable {
  /// What a minute on the ADE Cloud iPhone uses, in thousandths of a credit.
  let phoneMilliPerMinute: Int
  /// Pricing v3's shown scale (`creditScale`): shown credits = milli / 1000 x
  /// scale. 1 (the old unit) until the server sends one. Read from the
  /// account, never a constant of the app.
  let scale: Int

  /// The words before the account is read: one credit a minute on the iPhone.
  static let credits = CloudBalanceWords(phoneMilliPerMinute: 1000)

  init(phoneMilliPerMinute: Int, scale: Int = 1) {
    self.phoneMilliPerMinute = phoneMilliPerMinute
    self.scale = max(1, scale)
  }
  init(_ account: CloudPhoneAccount?) {
    let perMinute = account?.credits?.phoneMilliPerMinute ?? 0
    phoneMilliPerMinute = perMinute > 0 ? perMinute : CloudBalanceWords.credits.phoneMilliPerMinute
    scale = max(1, account?.pricing?.creditScale ?? account?.catalog?.creditScale ?? 1)
  }

  /// A balance or used amount at the account's scale: "4,180". Under Pricing
  /// v3 (scale above 1) always whole credits, rounded down; at the
  /// old unit today's tenths ("2.5"). Rates use `CloudAdPriceWords`.
  func number(_ milli: Int) -> String {
    guard scale > 1 else { return cloudCredits(milli, scale: scale) }
    return wholeCredits(milli).formatted(.number.locale(Locale(identifier: "en_US")))
  }

  /// Whole shown credits, rounded down.
  func wholeCredits(_ milli: Int) -> Int { max(0, milli) * scale / 1000 }

  /// "credits".
  var unit: String { "credits" }
  /// "Credits".
  var title: String { "Credits" }
  /// "ADE Cloud credits".
  var cloudUnit: String { "\(Brand.cloudName) \(unit)" }
  /// "free credits".
  var free: String { "free \(unit)" }
  /// "free cloud credits".
  var freeCloud: String { "free cloud \(unit)" }
  /// "Extra credits": past the plan, on a paid plan.
  var extra: String { "Extra \(unit)" }

  /// A number of them with the unit: "42.5 credits", "1 credit".
  func amount(_ milli: Int) -> String {
    let number = number(milli)
    return "\(number) \(number == "1" ? "credit" : "credits")"
  }

  /// A number of them in words: "20 credits", "1 credit".
  func spelled(_ milli: Int) -> String { amount(milli) }

  /// A size that never uses the balance: "Uses no credits".
  var smallNever: String { "Uses no credits" }
  /// "Uses no credits".
  var neverUsesYours: String { "Uses no credits" }
  /// "They use no credits".
  var theyNeverUse: String { "They use no credits" }

  /// What a size uses, its rate in credits: "Uses 2.5 credits an hour".
  func uses(_ tier: CloudPhoneTier) -> String {
    guard tier.usesHours else { return neverUsesYours }
    return "Uses \(hourly(milli: tier.multiplierMilli))"
  }

  /// A rate, short and lowercase, for a before → after line (`CloudUnitWords.hourly`):
  /// "0 credits an hour", "1 credit an hour", "2.5 credits an hour".
  /// A price is never rounded down to a tenth as a balance is: 1.65 stays "1.65".
  func hourly(milli: Int) -> String {
    let shown = (Double(max(0, milli) * scale) / 10).rounded() / 100
    let text = shown.formatted(.number.precision(.fractionLength(0...2)).locale(Locale(identifier: "en_US")))
    return "\(text) \(text == "1" ? "credit" : "credits") an hour"
  }

  /// A size change's rates, now → after (`cloudTierChangeRateText`): "4 credits
  /// an hour now → 1 credit an hour on Medium"; with no size now "1 credit an
  /// hour on Medium"; the size it is already "Medium now · 1 credit an hour".
  func changeRates(from: CloudPhoneTier?, to: CloudPhoneTier) -> String {
    let after = hourly(milli: to.multiplierMilli)
    guard let from else { return cloudCapitalized("\(after) on \(to.label)") }
    if from.id == to.id { return "\(to.label) now · \(after)" }
    return "\(cloudCapitalized(hourly(milli: from.multiplierMilli))) now → \(after) on \(to.label)"
  }

  /// How long the credits left last at a size (`cloudTierHoursOnText`): "418
  /// credits last about 418 h on Medium."; nil on a size that uses none.
  func hoursOn(_ tier: CloudPhoneTier, leftMilli: Int) -> String? {
    guard tier.usesHours else { return nil }
    let left = amount(leftMilli)
    return "\(left) \(left.hasSuffix(" credit") ? "lasts" : "last") about \(tier.hoursLeftLabel(leftMilli)) on \(tier.label)."
  }

  /// The offer, as every surface says it (`CLOUD_SMALL_UNLIMITED_SENTENCE`). Never "0 credits".
  var smallUnlimitedSentence: String { "Unlimited Small Linux hours. \(theyNeverUse)." }

  /// A plan's month: "100 credits a month".
  func monthly(_ milli: Int) -> String { "\(number(milli)) \(unit) a month" }

  /// The hero's label over the number left.
  var leftTitle: String { "Credits left this month" }

  /// "of 600 credits".
  func of(_ milli: Int) -> String { "of \(amount(milli))" }

  /// "credits until Dec 1".
  func until(_ date: String) -> String { "credits until \(date)" }
  /// "50 credits a month".
  func planSentence(_ milli: Int) -> String { "\(spelled(milli)) a month" }

  /// Out of the balance, on the notices card.
  func outNotice(smallUsesBalance: Bool) -> String {
    smallUsesBalance
      ? "You're out of \(unit). Your computers stop until your \(unit) reset; running work on them saves first."
      : "You're out of \(unit). Small computers keep working. Bigger sizes stop until your \(unit) reset; running work on them saves first."
  }

  /// Free's Small with sponsored cards off.
  var smallWithoutCards: String { "Small computers use credits, half a credit for each hour awake" }

  /// "Waking it uses ADE Cloud credits."
  var wakingUses: String { "Waking it uses \(cloudUnit)." }

  // The ADE Cloud iPhone: a minute's rate of the credits.

  /// "1 credit a minute".
  var phoneRate: String { "\(spelled(phoneMilliPerMinute)) a minute" }

  /// The sheet's header: the credits left, "42 credits left".
  func phoneLeft(_ minutes: CloudIphoneStatus.Minutes) -> (text: String, spoken: String) {
    let milli = max(0, minutes.left) * phoneMilliPerMinute
    return ("\(amount(milli)) left", "\(spelled(milli)) left this period")
  }

  /// Under Start phone: where its time comes from.
  /// `rate`: Pricing v3's pair ("4 credits a minute with ads · 5 with no ads"); today's rate without it.
  func phoneStartNote(device: String, rate: String? = nil) -> String {
    "Starts an \(device) simulator in the cloud. It uses \(rate ?? phoneRate) of your \(Brand.cloudName) credits."
  }
}

/// "3 cloud computers" (`cloudComputersPhrase`).
func cloudComputersPhrase(_ count: Int) -> String {
  "\(count) cloud \(count == 1 ? "computer" : "computers")"
}

/// Whose borrowed DAEX Cloud computers a delete question warns about.
enum CloudBorrowedDeleteSubject: Equatable {
  case chat
  case sideChat
  case chats
  case session
  case lane
  case lanes
  /// A cloud computer that holds no lane.
  case computer
  case scout
}

/// First sentence of a chat or lane delete confirmation when the target(s)
/// own one or more live borrowed DAEX Cloud computers. Nil when `borrowed` is empty.
func cloudBorrowedDeleteSentence(
  _ borrowed: [CloudServerInstance],
  subject: CloudBorrowedDeleteSubject
) -> String? {
  guard !borrowed.isEmpty else { return nil }
  let laneOwned = borrowed.contains { $0.isLaneBorrowed }
  let onlyLaneOwned = borrowed.allSatisfy(\.isLaneBorrowed)
  let owner: String
  switch subject {
  case .chat: owner = "this chat borrowed"
  case .sideChat: owner = "the side chat borrowed"
  case .chats: owner = "these chats borrowed"
  case .session: owner = "this session borrowed"
  case .lane:
    owner = laneOwned
      ? (onlyLaneOwned ? "this lane borrowed" : "this lane or its chats borrowed")
      : "this lane's chats borrowed"
  case .lanes:
    owner = laneOwned
      ? (onlyLaneOwned ? "these lanes borrowed" : "these lanes or their chats borrowed")
      : "these lanes' chats borrowed"
  case .computer:
    owner = laneOwned ? "this computer's lane or chats borrowed" : "this computer's chats borrowed"
  case .scout: owner = "this scout borrowed"
  }
  return "This also deletes \(cloudBorrowedPhrase(borrowed)) \(owner). \(cloudBorrowedFilesGo(borrowed.count))"
}

private func cloudBorrowedFilesGo(_ count: Int) -> String {
  "Anything saved only on \(count == 1 ? "it" : "them") is gone."
}

/// The delete question of a borrowed computer alone (the desktop's `deleteRunnerNow` and `BORROWED_COMPUTER_GOES`).
enum CloudBorrowedDeleteWords {
  /// "borrowed Mac": what a person calls one in a sentence.
  static func noun(mac: Bool) -> String { mac ? "borrowed Mac" : "borrowed computer" }
  static func name(mac: Bool) -> String { mac ? "Borrowed Mac" : "Borrowed computer" }
  static func button(mac: Bool) -> String { "Delete \(noun(mac: mac))" }

  /// What stays. In the borrowing chat: its own computer (`ownComputer`: "Mac", "Linux computer"), or its machine when it has none.
  static func chatStays(ownComputer: String?) -> String {
    ownComputer.map { "This chat and its \($0) stay." } ?? "This chat and the code on its machine stay."
  }

  /// What stays when a lane owns the borrowed runner: the lane and every chat in it.
  static func laneStays(ownComputer: String?) -> String {
    ownComputer.map { "This lane, its chats and its \($0) stay." } ?? "This lane and its chats stay."
  }

  /// In a list of computers.
  static let borrowerStays = "The chat that borrowed it stays."
  static let laneBorrowerStays = "The lane that borrowed it stays."

  static func message(stays: String) -> String {
    "\(cloudBorrowedFilesGo(1)) It stops and uses no more credits. \(stays)"
  }

  /// Where only the computer goes and no price shows (the computer limit).
  static let goes = "\(cloudBorrowedFilesGo(1)) \(borrowerStays)"
  static let laneGoes = "\(cloudBorrowedFilesGo(1)) \(laneBorrowerStays)"
}

/// "the DAEX Cloud Mac", "the DAEX Cloud computer and DAEX Cloud Mac".
private func cloudBorrowedPhrase(_ borrowed: [CloudServerInstance]) -> String {
  let macCount = borrowed.filter(\.isMac).count
  if borrowed.count == 1 { return macCount == 1 ? "the \(CloudMacWords.name)" : "the \(Brand.cloudName) computer" }
  if macCount == borrowed.count { return "the \(macCount) \(CloudMacWords.name)s" }
  if macCount == 1, borrowed.count == 2 { return "the \(Brand.cloudName) computer and \(CloudMacWords.name)" }
  return "the \(borrowed.count) \(Brand.cloudName) computers"
}

/// Prepends `cloudBorrowedDeleteSentence` before `base` when `borrowed` is non-empty,
/// so the borrowed computer is always named first in delete questions.
func cloudPrependingBorrowedDelete(
  _ borrowed: [CloudServerInstance],
  subject: CloudBorrowedDeleteSubject,
  to base: String
) -> String {
  guard let lead = cloudBorrowedDeleteSentence(borrowed, subject: subject) else { return base }
  let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? lead : "\(lead) \(trimmed)"
}

/// "4", "7.5": a GB figure without a trailing ".0".
func cloudGbText(_ gb: Double) -> String {
  gb.formatted(.number.precision(.fractionLength(0...1)))
}

/// "3.4 GB", "820 MB" (`formatGb`).
func cloudGb(_ gb: Double) -> String {
  if gb > 0 && gb < 1 { return "\(max(1, Int((gb * 1000).rounded()))) MB" }
  let rounded = gb >= 100 ? gb.rounded() : (gb * 10).rounded() / 10
  return "\(cloudGbText(rounded)) GB"
}

/// Every date on the page is read in UTC, as the plan's period ends at
/// midnight UTC: "resets Dec 1" everywhere (`formatCloudDate`).
func cloudDate(_ ms: Double) -> String {
  let formatter = DateFormatter()
  formatter.locale = Locale.current
  formatter.timeZone = TimeZone(identifier: "UTC")
  formatter.setLocalizedDateFormatFromTemplate("MMM d")
  return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
}

/// "just now", "5 min ago", "3 h ago", "4 days ago".
func cloudAgo(_ ms: Double, now: Date) -> String {
  let seconds = max(0, now.timeIntervalSince1970 - ms / 1000)
  if seconds < 60 { return "just now" }
  if seconds < 3600 { return "\(Int(seconds / 60)) min ago" }
  if seconds < 86_400 { return "\(Int(seconds / 3600)) h ago" }
  let days = Int(seconds / 86_400)
  return days == 1 ? "yesterday" : "\(days) days ago"
}

// MARK: - "You're on Plus"

/// A purchase or a move up that just landed (the desktop's `CloudPlanMoment`).
struct CloudPlanMoment: Equatable {
  /// `<plan>:<periodStart>`, as `CloudPlanSeenStore.momentKey`.
  let key: String
  /// The account it is about (`CloudPlanSeenStore.accountKey`).
  let accountKey: String
  let planId: String
  let includedMilli: Int
  /// The plan's cloud computers (Pricing v2); nil from an older server.
  let computerLimit: Int?
  let renewsAt: Double
  /// Free hours left before the upgrade that the paid period replaced; nil when none were.
  let replacedFreeMilli: Int?
  /// The account's unit when the plan landed.
  let words: CloudBalanceWords

  var title: String { "You're on \(cloudPlanLabel(planId))" }

  var detail: String {
    let amount = words.number(includedMilli)
    var line = computerLimit.map { "\(cloudComputersPhrase($0)) and \(words.monthly(includedMilli)). Renews \(cloudDate(renewsAt))." }
      ?? "\(words.monthly(includedMilli)). Renews \(cloudDate(renewsAt))."
    if let replaced = replacedFreeMilli {
      line += " Your \(words.number(replaced)) unused \(words.free) were replaced by \(cloudPlanLabel(planId))'s \(amount)."
    }
    return line
  }
}

/// What this phone last saw of the account, per account (its invite code):
/// the plan, the period and the hours left then (the desktop's
/// `cloudPlanMoment.ts`, in UserDefaults). A phone that never saw the account
/// seeds quietly, so updating the app never celebrates an old purchase; a
/// moment is said once per account, plan and period.
enum CloudPlanSeenStore {
  static let defaultsKey = "ade.cloud.planSeen.v1"
  private static let rank: [String: Int] = ["free": 0, "plus": 1, "pro": 2, "max": 3]

  /// The account's invite code; without one, a shared "account" key that
  /// another account on this phone could have written, so it records but
  /// never celebrates (`canCelebrate` false), as on the desktop.
  static func accountKey(_ account: CloudPhoneAccount) -> (key: String, canCelebrate: Bool) {
    if let code = account.referral?.code, !code.isEmpty { return (code, true) }
    return ("account", false)
  }

  /// `<plan>:<periodStart>`: a moment is said once per account, plan and period.
  static func momentKey(_ account: CloudPhoneAccount) -> String {
    "\(account.currentPlanId):\(Int(account.billing?.periodStart ?? 0))"
  }

  /// Records what the account shows now and returns the moment to show, if the plan just went up.
  static func observe(_ account: CloudPhoneAccount, defaults: UserDefaults = .standard) -> CloudPlanMoment? {
    let planId = account.currentPlanId
    let periodStart = account.billing?.periodStart ?? 0
    let key = momentKey(account)
    var all = defaults.dictionary(forKey: defaultsKey) as? [String: [String: Any]] ?? [:]
    let (accountKey, canCelebrate) = accountKey(account)
    let previous = all[accountKey]
    let previousPlan = previous?["planId"] as? String
    let previousStart = previous?["periodStart"] as? Double
    let previousLeft = previous?["leftMilli"] as? Int ?? 0
    let celebrated = previous?["celebrated"] as? String
    // Paid and in good standing: a failed payment is never a moment.
    let landed = planId != "free" && account.plan == "paid" && account.billing?.notice != "past_due"
    let wentUp = (rank[planId] ?? 0) > (rank[previousPlan ?? "free"] ?? 0)
    let moment: CloudPlanMoment? = (canCelebrate && previousPlan != nil && landed && celebrated != key && wentUp) ? CloudPlanMoment(
      key: key,
      accountKey: accountKey,
      planId: planId,
      includedMilli: account.hours.includedMilli,
      computerLimit: account.computerLimit,
      renewsAt: account.billing?.periodEnd ?? 0,
      replacedFreeMilli: previousPlan == "free" && previousStart != periodStart && previousLeft > 0 ? previousLeft : nil,
      words: CloudBalanceWords(account)
    ) : nil
    var record: [String: Any] = ["planId": planId, "periodStart": periodStart, "leftMilli": max(0, account.hours.leftMilli)]
    if let shown = moment?.key ?? celebrated { record["celebrated"] = shown }
    all[accountKey] = record
    defaults.set(all, forKey: defaultsKey)
    return moment
  }
}

// MARK: Cloud computer labels

/// What a person sees for any ADE Cloud computer: "ADE Cloud". ADE Cloud is one
/// machine to the person; its lane computers and a CTO home computer never
/// show their own names (an instance id as host name, a lane-derived name).
/// The account's cloud computers as last read, kept on this phone (lane names
/// and ids, no secret), so the Machines list, pickers and chat headers name
/// them before the ADE Cloud page is opened. A label only: routing keeps the
/// machine key.
enum CloudLaneComputerLabels {
  static let defaultsKey = "ade.cloudLaneComputers.v1"
  /// The name for any ADE Cloud computer.
  static let cloudLabel = ADECloudMachine.name

  /// Records the lane computers of a good read of the account's computers,
  /// and tells views that show the labels outside an observed model (the PRs
  /// header) when they changed (`CloudLaneComputerLabelsRevision`).
  @MainActor
  static func note(_ machines: [CloudPhoneMachine], defaults: UserDefaults = .standard) {
    var lanes: [String: String] = [:]
    for machine in machines {
      // Every cloud computer counts, a CTO home with no lane too.
      let laneName = machine.lane?.laneName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      lanes[machine.instanceId.lowercased()] = laneName
      if let key = machine.machineKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty { lanes[key.lowercased()] = laneName }
    }
    if (defaults.dictionary(forKey: defaultsKey) as? [String: String]) == lanes { return }
    defaults.set(lanes, forKey: defaultsKey)
    CloudLaneComputerLabelsRevision.shared.value += 1
  }

  /// Adds the lane computers of the account server's computer list
  /// (`GET /cloud/instances`, read with no computer of the person's own):
  /// each computer made for a lane carries its lane name and, once joined,
  /// its machine key. Adds only: the full list above stays the one that
  /// drops a computer.
  @MainActor
  static func noteServerInstances(_ instances: [CloudServerInstance], defaults: UserDefaults = .standard) {
    var lanes = defaults.dictionary(forKey: defaultsKey) as? [String: String] ?? [:]
    let before = lanes
    for instance in instances {
      let laneName = instance.metadata["ade_lane_name"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      lanes[instance.id.lowercased()] = laneName
      if let key = instance.metadata["ade_machine_key"]?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty { lanes[key.lowercased()] = laneName }
    }
    if lanes == before { return }
    defaults.set(lanes, forKey: defaultsKey)
    CloudLaneComputerLabelsRevision.shared.value += 1
  }

  /// "ADE Cloud" for a cloud computer known by its machine key or host name; nil for any other machine.
  static func label(machineKey: String?, hostName: String? = nil, defaults: UserDefaults = .standard) -> String? {
    let lanes = defaults.dictionary(forKey: defaultsKey) as? [String: String] ?? [:]
    guard !lanes.isEmpty else { return nil }
    for candidate in [machineKey, hostName] {
      guard let id = candidate?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else { continue }
      if lanes[id] != nil { return cloudLabel }
    }
    return nil
  }

  /// `name`, or "ADE Cloud" when the machine is an ADE Cloud computer.
  static func present(_ name: String, machineKey: String?, hostName: String? = nil) -> String {
    label(machineKey: machineKey, hostName: hostName) ?? name
  }
}

/// Bumped when the saved lane-computer labels change, for a view that reads
/// them through a plain value (`PRsTabShell` rebuilds its inputs on it).
@MainActor
final class CloudLaneComputerLabelsRevision: ObservableObject {
  static let shared = CloudLaneComputerLabelsRevision()
  @Published var value = 0
}

extension AccountMachine {
  /// The name a row shows: "ADE Cloud" for any ADE Cloud computer,
  /// else `displayName`. Rename fields and name matching keep `displayName`.
  var presentedName: String {
    CloudLaneComputerLabels.label(machineKey: machineKey, hostName: name) ?? displayName
  }
}

/// The phrase with its first letter in capitals; one that starts with a number ("0 credits an hour") stays as it is.
func cloudCapitalized(_ phrase: String) -> String {
  phrase.prefix(1).uppercased() + phrase.dropFirst()
}

/// The Cloud iPhone's minutes to show: hidden only while a GitHub hold
/// leaves none (never "0 left" for credits that wait on GitHub). A newer
/// read with minutes left always shows, whatever an older account read said.
func cloudPhoneMinutesShown(_ minutes: CloudIphoneStatus.Minutes?, account: CloudPhoneAccount?) -> CloudIphoneStatus.Minutes? {
  guard let minutes else { return nil }
  return account?.hidesHeldBalance == true && minutes.left <= 0 ? nil : minutes
}

extension CloudPhoneAccount {
  /// A GitHub hold is what stands between this account and its free credits.
  /// Not for a refused free plan: connecting GitHub doesn't lift a refusal,
  /// so its explanation shows instead.
  var needsGitHubForFreeCredits: Bool {
    freeGithubGate != "open" && freeRulesApply && hours.leftMilli <= 0
      && freePlan?.state != "refused" && freePlan?.github?.state == "no_github"
  }

  /// True when the connected GitHub account is held (`used` or `too_new`) and switching GitHub accounts can lift it.
  var hasSwitchableGitHubHold: Bool {
    freeRulesApply && freePlan?.state != "refused"
      && (freePlan?.github?.state == "used" || freePlan?.github?.state == "too_new")
  }

  /// True when an admitted account has a linked GitHub login that is still under 30 days old
  /// (`oldEnoughAt != nil`), so verification/network limits require switching to another GitHub account.
  var hasYoungGitHubLogin: Bool {
    guard let gh = freePlan?.github,
          let login = gh.githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines),
          !login.isEmpty else { return false }
    return gh.oldEnoughAt != nil
  }

  /// True when connecting or switching GitHub is the direct recovery action for held free credits.
  var hasActionableGitHubHoldForFreeCredits: Bool {
    needsGitHubForFreeCredits || (hasSwitchableGitHubHold && hours.leftMilli <= 0)
  }

  /// The period total stays constant as invite credits are spent.
  var totalHoursMilli: Int {
    max(0, hours.includedMilli) + max(0, earnedHours?.leftMilli ?? 0) + max(0, earnedHours?.usedThisPeriodMilli ?? 0)
  }

  var hidesHeldBalance: Bool { needsGitHubForFreeCredits && hoursLeftMilli <= 0 }
  var displayHoursLeftMilli: Int? { hidesHeldBalance ? nil : hoursLeftMilli }

  /// The free credits the server holds until GitHub is connected (it sends 0
  /// of them then): the free plan's, less what this period used before. None
  /// for a refused free plan, which gets nothing back (desktop
  /// `cloudCreditsWaitingForGithub`).
  var creditsWaitingForGitHub: (leftMilli: Int, totalMilli: Int) {
    guard needsGitHubForFreeCredits, hours.includedMilli <= 0,
          let total = catalog?.plans.free.includedMilli, total > 0 else { return (0, 0) }
    let planUsed = max(0, (hours.usedMilli ?? 0) - max(0, earnedHours?.usedThisPeriodMilli ?? 0))
    return (max(0, total - planUsed), total)
  }

  /// The credits the Cloud page shows (desktop `cloudHoursShownMilli`): what
  /// can be spent, plus the free credits that turn on with GitHub.
  var shownHoursLeftMilli: Int? {
    let waiting = creditsWaitingForGitHub.leftMilli
    return waiting > 0 ? hoursLeftMilli + waiting : displayHoursLeftMilli
  }

  /// The credits the person can spend, the plan's and invites', as every "hours left" and "minutes left" counts them (desktop `cloudHoursLeftMilli`).
  var hoursLeftMilli: Int { hours.leftMilli + max(0, earnedHours?.leftMilli ?? 0) }
}

// MARK: - DAEX Cloud Mac

/// Where a Mac is (`cloudMacPhaseOf` on desktop): the server's `mac` state,
/// with a start that ended with no Mac and a lost drive as their own phases.
enum CloudMacPhase: String, Equatable {
  case queued, starting, running, stopping, stopped
  case startFailed = "start_failed"
  case driveLost = "drive_lost"

  /// `state` is the phone's computer state (`running`, `starting`, `asleep`, …), read while `mac` is absent.
  init(_ mac: CloudMacState?, state: String?) {
    if let mac {
      if mac.failure == "drive_lost" { self = .driveLost; return }
      if mac.startFailed == true, !["running", "starting", "queued"].contains(mac.state) { self = .startFailed; return }
      self = CloudMacPhase(rawValue: mac.state) ?? .stopped
      return
    }
    switch state {
    case "running": self = .running
    case "starting", "provisioning", "waking": self = .starting
    case "stopping": self = .stopping
    default: self = .stopped
    }
  }

  /// The short word (`CLOUD_MAC_PHASE_LABEL`).
  var label: String {
    switch self {
    case .queued: return "Waiting for a Mac"
    case .starting: return "Starting"
    case .running: return "On"
    case .stopping: return "Stopping"
    case .stopped: return "Stopped"
    case .startFailed: return "Couldn't start"
    case .driveLost: return "Drive lost"
    }
  }

  var tone: ADEKitTone {
    switch self {
    case .running: return .ok
    case .queued, .starting, .stopping: return .warn
    case .stopped: return .neutral
    case .startFailed, .driveLost: return .crit
    }
  }

  /// On its way up or down: no Start and no Stop now.
  var isMoving: Bool { self == .queued || self == .starting || self == .stopping }
}

/// Every word the phone says about a DAEX Cloud Mac (`shared/cloudMac.ts`).
/// The server decides each fact; this only words them. Change both together.
enum CloudMacWords {
  static let name = "\(Brand.cloudName) Mac"
  /// `CLOUD_MAC_START_WORDS`: how long a start takes, never the catalog's seconds.
  static let startWords = "in a minute or two"
  /// `CLOUD_COMPUTER_UNAVAILABLE_SENTENCE`, for a server that sent no message.
  static let unavailableSentence = "This lane's computer isn't available right now, so \(Brand.name) can't wake it or send it messages. The lane, its work and its chats are kept."
  static let unavailableLabel = "Not available"
  /// `CLOUD_COMPUTER_SIGNED_OUT_LABEL`, `CLOUD_COMPUTER_SIGNED_OUT_SENTENCE` and `CLOUD_COMPUTER_SIGN_IN_LABEL`.
  static let signedOutLabel = "Signed out"
  static let signedOutSentence = "It can't run chats until it signs in to \(Brand.name) again. Its files are safe. Signing in stops work that still runs on it."
  static let signInLabel = "Sign in again"
  /// A wake that can't bring it back (`CLOUD_COMPUTER_SIGNED_OUT_CONNECT`).
  static let signedOutConnect = "This computer is signed out of \(Brand.name). Open it in \(Brand.cloudName) and choose \(signInLabel)."
  /// The chat's line and its empty page while a computer is signed out, or signs in again.
  static func signedOutTitle(signingIn: Bool) -> String { signingIn ? "Signing in the computer…" : "Computer signed out" }
  static func signedOutDetail(signingIn: Bool) -> String { signingIn ? "This takes a few minutes. Keep \(Brand.name) open." : signedOutSentence }

  /// `CLOUD_MAC_STATE_SENTENCES`, for a state the server sent no message with.
  static func stateSentence(_ state: String) -> String? {
    switch state {
    case "queued": return "Waiting for a free Mac. It starts as soon as one is free, and nothing is charged while it waits."
    case "starting": return "Starting the Mac with this lane's drive. It's ready \(startWords)."
    case "running": return "The Mac is on."
    case "stopping": return "Work stopped, so the Mac is saving its drive and stopping."
    case "stopped": return "The Mac is stopped and its drive is kept. The next message starts it again \(startWords)."
    default: return nil
    }
  }

  /// Why the server refuses `action` on a Mac (`CLOUD_MAC_UNSUPPORTED_SENTENCES`).
  static func unsupportedSentence(_ action: String) -> String {
    switch action {
    case "resize": return "A \(name) has one size, so it can't change size."
    case "disk_grow": return "A \(name)'s drive can't grow. Free up space on it instead."
    case "copy": return "A \(name) can't be copied. Start a new Mac lane from the same branch instead."
    case "move": return "A lane on a \(name) can't move to another computer. Push its branch and start a new lane there."
    case "update": return "A \(name) updates \(Brand.name) each time it starts, so there is nothing to update now."
    case "backup": return "A \(name) keeps its drive between starts and has no snapshots. Your lane's work is saved as for any cloud lane."
    default: return "A \(name) can't do this."
    }
  }

  /// A stop the person asked for, while the drive saves (the server's
  /// `mac.message` after a person's own Stop now).
  static let stoppedByYouSentence = "You stopped the Mac; it is saving its drive."

  /// The re-reads of a Mac page while its Mac moves, in seconds apart: a few
  /// seconds at first, then slower; about 10 minutes in all, then it stops.
  static let movingReadDelays: [Double] = [3, 3, 5, 5, 10, 10, 15, 20, 30, 30, 60, 60, 60, 60, 60, 60, 60, 60]

  /// The server's sentence for the state (or why the start failed).
  /// `stoppedByYou`: this phone's own Stop now, for a server that sent no sentence.
  static func sentence(_ mac: CloudMacState?, stoppedByYou: Bool = false) -> String? {
    guard let mac else { return nil }
    if let message = mac.message { return message }
    if mac.startFailed == true { return nil }
    if stoppedByYou && mac.state == "stopping" { return stoppedByYouSentence }
    return stateSentence(mac.state)
  }

  /// "7.4 of 20 GB": the drive as the last stop saved it, or its size before the first save.
  static func driveText(_ mac: CloudMacState?) -> String? {
    guard let drive = mac?.drive else { return nil }
    guard let used = drive.usedGb else { return "\(cloudGbText(drive.sizeGb)) GB drive" }
    let shown = used >= 10 ? used.rounded() : (used * 10).rounded() / 10
    return "\(cloudGbText(shown)) of \(cloudGbText(drive.sizeGb)) GB"
  }

  /// `cloudMacDriveSlowWakeHint`: a drive over 10 GB can make a start slower (each start brings the saved drive back).
  static func driveSlowWakeHint(_ mac: CloudMacState?) -> String? {
    let live = mac?.state == "running" ? mac?.drive?.live : nil
    let usedGb = live.flatMap { $0.totalBytes > 0 ? $0.usedBytes / (1024 * 1024 * 1024) : nil } ?? mac?.drive?.usedGb
    guard let usedGb, usedGb > 10 else { return nil }
    return "Over 10 GB on the drive can make the Mac slower to start."
  }

  /// `CLOUD_MAC_DRIVE_FILLING_NEXT`: what happens as a running Mac's drive fills, shown from 80% used.
  static let driveFillingNext = "When only 15% of it is free, \(Brand.name) removes download caches by itself, and at 10% also the Xcode build data when Xcode is not running. New agent work pauses when only 5% of it is free."

  /// "6 CPU · 8 GB · 20 GB drive".
  static func shapeText(_ offer: CloudMacOffer) -> String {
    "\(offer.cpu) CPU · \(cloudGbText(offer.memoryGb)) GB · \(cloudGbText(offer.driveGb)) GB drive"
  }

  /// The Mac's price, as every price on the page reads it: "4 credits a minute
  /// with ads · 5 with no ads" under Pricing v3 (`ad`), else "5 credits a minute".
  static func rateText(_ offer: CloudMacOffer, words: CloudBalanceWords, ad: CloudAdPriceWords? = nil) -> String {
    if let ad { return ad.rate(ratePair(offer), unit: .minute) }
    return "\(words.amount(Int(offer.creditMilliPerMinute.rounded()))) a minute"
  }

  /// The Mac's two prices a minute; one price (the full one twice) without an ad price.
  static func ratePair(_ offer: CloudMacOffer) -> CloudRatePair {
    CloudRatePair(fullMilli: offer.creditMilliPerMinute, adMilli: offer.adCreditMilliPerMinute)
  }

  /// The rate a Mac uses now: its ad price while ads are on (and two prices show), else the full one.
  private static func rateNow(_ offer: CloudMacOffer, ad: CloudAdPriceWords?) -> Double {
    guard let ad, ad.pricing.showsTwoPrices, ad.pricing.ads.on, !ad.adsCoverAnother, let adRate = offer.adCreditMilliPerMinute,
          adRate > 0, adRate < offer.creditMilliPerMinute else { return offer.creditMilliPerMinute }
    return adRate
  }

  private static func minutesText(_ leftMilli: Int, per rate: Double) -> String {
    let minutes = Int((Double(max(0, leftMilli)) / max(1, rate)).rounded(.down))
    let hours = minutes / 60
    let rest = minutes % 60
    if hours == 0 { return "\(minutes) min" }
    let h = hours.formatted(.number.locale(Locale(identifier: "en_US")))
    // From 10 hours on, whole hours read faster: "83 h", not "83 h 20 min".
    return rest > 0 && hours < 10 ? "\(h) h \(rest) min" : "\(h) h"
  }

  /// How long `leftMilli` lasts on a Mac at the price paid now, rounded down:
  /// "1 h 40 min", "45 min", "20 h". Pass every credit the person can spend.
  /// `paysNow`: what one Mac pays a minute now, as the server says (`CloudShownPrice.nowMilli`).
  static func timeAt(_ offer: CloudMacOffer, leftMilli: Int, ad: CloudAdPriceWords? = nil, paysNow: Double? = nil) -> String {
    minutesText(leftMilli, per: paysNow ?? rateNow(offer, ad: ad))
  }

  /// Why `provider` can't start on a Mac (`cloudMacProviderRefusal`), or nil.
  static func providerRefusal(_ offer: CloudMacOffer?, provider: String?, cli: Bool, label: String? = nil) -> String? {
    guard let offer, let provider, let entry = offer.providers.first(where: { $0.provider == provider }) else { return nil }
    if cli ? entry.cli : entry.chat { return nil }
    if let sentence = entry.sentence.flatMap({ nonEmptyTrimmed($0) }) { return sentence }
    let shown = label.flatMap { nonEmptyTrimmed($0) } ?? provider
    return cli
      ? "\(shown) CLI sessions don't run on a \(name) yet. Pick Linux, or another CLI."
      : "\(shown) doesn't run on a \(name) yet. Pick Linux, or another model."
  }
}

extension CloudPhoneAccount {
  /// The account's Mac offer, or nil: no Mac shows while the catalog leaves it out.
  var macOffer: CloudMacOffer? { catalog?.mac }
}
