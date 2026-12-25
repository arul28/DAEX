import SwiftUI

// What the cloud button and its sheet say about a lane's computer, as
// plain values (`cloudLaneStatusModel`): its power, price and lines. No views.

// MARK: - The cloud button's state and its sheet

/// The cloud button's mark (`CloudLanePower` in desktop's `cloudLaneStatus.ts`).
enum CloudLanePower: Equatable {
  case awake, asleep, waking, stopping, trouble

  /// The mark's words (`cloudLanePowerText`). A DAEX Cloud Mac never sleeps:
  /// it stops (only its drive is kept) and starts again, or waits for a free Mac.
  func text(macPhase: CloudMacPhase?, updating: Bool = false) -> String {
    if self == .waking && updating { return "Updating" }
    guard let macPhase else {
      switch self {
      case .awake: return "Awake"
      case .asleep: return "Asleep"
      case .waking: return "Waking"
      case .stopping: return "Going to sleep"
      case .trouble: return "Needs a look"
      }
    }
    switch self {
    case .awake: return CloudMacPhase.running.label
    case .waking: return macPhase == .queued ? CloudMacPhase.queued.label : CloudMacPhase.starting.label
    case .stopping: return CloudMacPhase.stopping.label
    case .asleep: return CloudMacPhase.stopped.label
    case .trouble: return macPhase == .startFailed || macPhase == .driveLost ? macPhase.label : "Needs a look"
    }
  }

  var tone: ADEKitTone {
    switch self {
    case .awake: return .ok
    case .waking, .stopping: return .warn
    case .asleep: return .neutral
    case .trouble: return .crit
    }
  }
}

/// The mark for a cloud lane's computer, from what the phone reads (never a
/// wake). Nil where the lines at the top say it instead: a deleted computer,
/// a failed wake, a refusal. `stopAsked`: a Sleep from this phone is on its
/// way, so it reads going to sleep from the tap (desktop's pending power).
func cloudLanePower(state: CloudLaneState?, computer: CloudLaneComputerWords, stopAsked: Bool) -> CloudLanePower? {
  switch state {
  case nil, .deleted?, .wakeFailed?, .refused?:
    return nil
  case .waking?:
    return .waking
  case .signedOut(let signingIn)?:
    return signingIn ? .waking : .trouble
  case .awake?:
    // A Mac saving its drive reads stopped on the server while its link may still be up: still stopping.
    return stopAsked || computer.macPhase == .stopping ? .stopping : .awake
  case .asleep?:
    if stopAsked || computer.macPhase == .stopping || computer.stopping { return .stopping }
    if computer.unavailable != nil { return .trouble }
    if computer.macPhase == .startFailed || computer.macPhase == .driveLost { return .trouble }
    if computer.macPhase == .queued || computer.macPhase == .starting { return .waking }
    return .asleep
  }
}

/// The power state of a borrowed DAEX Cloud computer, from its account-server row
/// (never from the chat's own host socket).
func cloudBorrowedPower(
  instance: CloudServerInstance,
  stopAsked: Bool,
  wakingAsked: Bool = false,
  signingIn: Bool = false
) -> CloudLanePower {
  if instance.signedOut && instance.unavailable == nil {
    return signingIn ? .waking : .trouble
  }
  if stopAsked || instance.idleSaving || instance.isStopping || instance.macStopping {
    return .stopping
  }
  if instance.isAwake {
    return .awake
  }
  if wakingAsked || instance.isComingUp {
    return .waking
  }
  if instance.unavailable != nil {
    return .trouble
  }
  if instance.isMac {
    let phase = CloudMacPhase(instance.mac, state: cloudPhoneMachineState(serverStatus: instance.status))
    if phase == .startFailed || phase == .driveLost { return .trouble }
    if phase == .queued || phase == .starting { return .waking }
    if phase == .stopping { return .stopping }
  }
  if instance.status == "error" || instance.status == "failed" {
    return .trouble
  }
  return .asleep
}

/// One sentence explaining why a borrowed computer is attached to this chat.
func cloudBorrowedWhyLine(isMac: Bool, chatRunsOnCloudComputer: Bool) -> String {
  if chatRunsOnCloudComputer {
    // The same system is never borrowed, so the chat's own computer is the other one.
    return isMac
      ? "This chat runs on its Linux computer and borrowed this one for Mac work. Each has its own price."
      : "This chat runs on its Mac and borrowed this one for Linux work. Each has its own price."
  }
  return "The agent runs on your machine and uses this computer for its tools."
}

/// One line of the cloud sheet: its text, a quieter detail after it, a tone.
struct CloudLaneStatusLine: Equatable, Identifiable {
  enum Tone: Equatable { case ok, warn, crit }
  let key: String
  let text: String
  var tone: Tone? = nil
  var detail: String? = nil
  var id: String { key }
}

/// One labelled fact of a running computer: "This run", "Credits left", "When work stops".
struct CloudLaneStatusFact: Equatable, Identifiable {
  let key: String
  let label: String
  let text: String
  var tone: CloudLaneStatusLine.Tone? = nil
  var id: String { key }
}

/// The price now: the rate, the other price beside it, and one sentence why.
struct CloudLaneStatusPrice: Equatable {
  let text: String
  var other: String? = nil
  var why: String? = nil
  /// The price with ads (true), the full price beside a cheaper one (false), one price (nil).
  var reduced: Bool? = nil
}

/// What the cloud sheet says about a lane's computer (`CloudLaneStatusModel`).
struct CloudLaneStatusModel: Equatable {
  var isMac: Bool
  /// "Mac · 6 CPU · 8 GB", "Linux · Medium · 4 CPU · 8 GB" ("now …" while a move runs).
  var identity: String
  /// "Awake", "Setting up", "Stopped", "Waking…".
  var stateText: String
  /// The lane's setup while a launch still sets it up, else nil.
  var setup: String?
  /// The lane's move while it runs, else nil.
  var job: CloudLaneStatusLine?
  /// A move runs now: no sleep or size change starts meanwhile.
  var changing: Bool
  /// Stopped or asleep with nothing wrong: the short lines instead of the running facts.
  var resting: Bool
  var price: CloudLaneStatusPrice?
  var facts: [CloudLaneStatusFact]
  var restingLines: [CloudLaneStatusLine]
  /// Trouble and the server's sentences, always shown.
  var alerts: [CloudLaneStatusLine]
  /// The rest, behind "Details".
  var details: [CloudLaneStatusLine]
  /// The Linux size's id, for the hero's size cloud.
  var tierId: String? = nil
  /// The run in one line for the hero: "Up 42m · 1 agent running".
  var run: String? = nil
  /// Agents work on it now.
  var agentsLit = false
  /// While awake: the rate now, this run and the credits left, in the meters' columns.
  var costTiles: [CloudTelemetryMeter] = []
  /// All its work is on GitHub, shown with the run (work not there yet is an alert).
  var workLine: CloudLaneStatusLine? = nil
}

/// "42m", "3h 5m", "2d 4h": how long it has been awake (`formatUptime`).
func cloudUptimeText(_ ms: Double) -> String {
  let minutes = max(0, Int((ms / 60_000).rounded(.down)))
  if minutes < 60 { return "\(max(1, minutes))m" }
  let hours = minutes / 60
  if hours < 24 { return minutes % 60 > 0 ? "\(hours)h \(minutes % 60)m" : "\(hours)h" }
  let days = hours / 24
  return hours % 24 > 0 ? "\(days)d \(hours % 24)h" : "\(days)d"
}

/// "Renews Dec 13", "Ends Dec 13", "Plus from Dec 13", "Payment failed",
/// "Resets Dec 13" (`heroPeriodChip`, in its order); nil before billing is read.
func cloudPeriodChipText(_ account: CloudPhoneAccount) -> String? {
  guard let billing = account.billing else { return nil }
  let end = cloudDate(billing.periodEnd)
  if billing.cancelAtPeriodEnd == true { return "Ends \(end)" }
  if billing.notice == "past_due" { return "Payment failed" }
  if let next = billing.nextPlanId, next != account.currentPlanId { return "\(cloudPlanLabel(next)) from \(end)" }
  return account.plan == "paid" ? "Renews \(end)" : "Resets \(end)"
}

/// A quota's tone by the percent left (`usageLeftLevel`).
private func cloudUsageLeftTone(_ percentLeft: Double) -> CloudLaneStatusLine.Tone? {
  if percentLeft <= 5 { return .crit }
  if percentLeft <= 20 { return .warn }
  return nil
}

/// "7.5", "18": a disk figure as the desktop menu writes it.
private func cloudLaneGbText(_ gb: Double) -> String {
  let shown = gb >= 10 ? gb.rounded() : (gb * 10).rounded() / 10
  return shown.formatted(.number.precision(.fractionLength(0...1)).grouping(.never))
}

private func cloudMinutesWords(_ minutes: Int) -> String {
  minutes == 1 ? "1 minute" : "\(minutes) minutes"
}

/// The lane's running move as the desktop menu titles it, with the server's
/// sentence after it. Nil with no running move.
func cloudLaneMoveLine(_ move: CloudServerMove?, laneName: String, tiers: [CloudPhoneTier]) -> CloudLaneStatusLine? {
  guard let move, !move.isFinished else { return nil }
  let to = move.sizeId.flatMap { id in tiers.first { $0.id == id }?.label }
  let title = to.map { "Moving \(laneName) to \(cloudSizeArticle($0)) \($0) computer" } ?? "Moving \(laneName) to \(move.kindWords)"
  return CloudLaneStatusLine(key: "job", text: title, detail: cloudPhoneWords(move.message))
}

/// The cloud sheet's model: desktop's `cloudLaneStatusModel`, line for line.
/// Every fact is from a read in hand (the account's computer list, the
/// account, the status read, the lane's launch and move); a missing one is
/// left out. The server decides every price, count and reason: this only
/// words them. `now` in ms; `timeText` words a time of day ("3:40 PM").
func cloudLaneStatusModel(
  power: CloudLanePower,
  instance: CloudServerInstance?,
  live: CloudComputerLiveStatus?,
  account: CloudPhoneAccount?,
  adWords: CloudAdPriceWords?,
  now: Double,
  job: CloudLaneStatusLine? = nil,
  setup: String? = nil,
  timeText: (Double) -> String,
  /// The sheet sits in a chat (not a CLI session): a next message there can bring the price with ads.
  inChat: Bool = false,
  /// True when inspecting a chat's borrowed runner computer rather than a lane's own computer.
  isBorrowed: Bool = false,
  /// True when the borrowing chat itself runs on a DAEX Cloud computer (so ads cover the main computer, not the borrowed one).
  chatRunsOnCloudComputer: Bool = false
) -> CloudLaneStatusModel {
  let isMac = instance?.isMac == true
  let macPhase: CloudMacPhase? = isMac ? CloudMacPhase(instance?.mac, state: instance.map { cloudPhoneMachineState(serverStatus: $0.status) }) : nil
  let offer = isMac ? account?.macOffer : nil
  let words = CloudBalanceWords(account)
  // A move that runs: the computer won't sleep on its idle clock, so that line is left out; the move's line says what happens.
  let changing = job != nil
  let tier: CloudPhoneTier? = isMac ? nil : instance?.resources.flatMap {
    cloudPhoneTier(type: instance?.type, cpu: $0.cpu, memoryGb: $0.memory, in: cloudPhoneTiers(account?.catalog))
  }

  // What it is.
  let cpu = isMac ? (instance?.resources?.cpu ?? offer?.cpu) : instance?.resources?.cpu
  let memory = isMac ? (instance?.resources?.memory ?? offer?.memoryGb) : instance?.resources?.memory
  let identity = cloudMachineIdentity(isMac: isMac, sizeLabel: tier?.label, cpu: cpu, memoryGb: memory, moving: changing)

  // Its state, with the setup: a computer that is on but still cloning is not ready yet.
  let shownSetup = power == .awake || power == .waking ? setup : nil
  let unavailable = instance?.unavailable
  let updating = instance?.isUpdating == true
  // A live link is the newer fact: the list can still say signed out for a moment (`cloudLaneState`).
  let signedOut = unavailable == nil && instance?.signedOut == true && (power == .trouble || power == .waking)
  let powerWord = unavailable != nil ? CloudMacWords.unavailableLabel
    : signedOut ? (power == .waking ? "Signing in" : CloudMacWords.signedOutLabel)
    : power.text(macPhase: macPhase, updating: updating)
  let stateText = shownSetup != nil ? "Setting up" : power == .waking ? "\(powerWord)…" : powerWord

  var alerts: [CloudLaneStatusLine] = []
  var details: [CloudLaneStatusLine] = []
  // The server's sentence for a computer it can't wake now; nothing here can start it.
  if let unavailable { alerts.append(.init(key: "unavailable", text: unavailable, tone: .warn)) }
  if signedOut { alerts.append(.init(key: "signed-out", text: "Signed out of \(Brand.name)", tone: .warn, detail: CloudMacWords.signedOutSentence)) }
  if isMac, let macPhase, macPhase != .running, macPhase != .stopped, let sentence = CloudMacWords.sentence(instance?.mac) {
    // Where the Mac is (waiting, starting, saving its drive), or why its start failed.
    let bad = macPhase == .startFailed || macPhase == .driveLost
    alerts.append(.init(key: "mac", text: sentence, tone: bad ? .warn : nil))
  }
  if power == .awake, let live {
    if let restarts = live.restarts, restarts > 0 {
      let since = isMac ? "started" : "woke"
      alerts.append(.init(key: "restarts", text: restarts == 1 ? "Restarted once since it \(since)" : "Restarted \(restarts) times since it \(since)", tone: .warn))
    }
    if live.outOfMemory == true || live.memory == "critical" {
      alerts.append(.init(key: "memory", text: "It ran out of memory", tone: .crit, detail: isMac ? nil : "A bigger size has more memory."))
    } else if live.memory == "pressure" {
      alerts.append(.init(key: "memory", text: "Memory is running low", tone: .warn, detail: isMac ? nil : "A bigger size has more memory."))
    }
  }

  // Its disk, behind Details unless it runs low. A running Mac's drive as this run's brain reported it (the
  // server sends it only from this run: the status read's, else the list's); otherwise as its last stop saved it.
  let gib = 1024.0 * 1024 * 1024
  var macLive: (used: Double, total: Double)?
  if isMac, power == .awake {
    if let used = live?.disk?.usedBytes, let total = live?.disk?.limitBytes, total > 0 {
      macLive = (used, total)
    } else if let report = instance?.mac?.drive?.live, report.totalBytes > 0 {
      macLive = (report.usedBytes, report.totalBytes)
    }
  }
  let limitGb = macLive.map { $0.total / gib } ?? instance?.resources?.disk ?? live?.disk?.limitBytes.map { $0 / gib }
  let usedGb = macLive.map { $0.used / gib } ?? live?.disk?.usedBytes.map { $0 / gib } ?? instance?.diskUsage?.totalGb
  var disk: CloudLaneStatusLine?
  if isMac, macLive == nil {
    disk = CloudMacWords.driveText(instance?.mac).map { CloudLaneStatusLine(key: "disk", text: "Drive \($0)") }
  } else if let usedGb, let limitGb, limitGb > 0 {
    disk = CloudLaneStatusLine(
      key: "disk",
      text: "\(isMac ? "Drive" : "Disk") \(cloudLaneGbText(min(usedGb, limitGb))) of \(cloudLaneGbText(limitGb)) GB used",
      tone: cloudUsageLeftTone(max(0, 100 - usedGb / limitGb * 100))
    )
  }
  if let disk {
    if disk.tone == .warn || disk.tone == .crit { alerts.append(disk) } else { details.append(disk) }
    // A filling Mac drive can't grow: one line on what happens next.
    if isMac, disk.tone != nil { alerts.append(.init(key: "drive-next", text: CloudMacWords.driveFillingNext)) }
    // A big Mac drive that isn't filling: the quiet slow-start hint, under the drive line.
    if isMac, disk.tone == nil, let hint = CloudMacWords.driveSlowWakeHint(instance?.mac) { details.append(.init(key: "drive-wake", text: hint)) }
  }
  // What this computer used this period, as the server counted it (awake: in its cost tiles).
  if power != .awake, let used = instance?.usedMilli { details.append(.init(key: "used", text: "Used this period: \(words.amount(used))")) }

  // Its work on GitHub: not there yet is an alert; all there shows with the run. Unknown says nothing.
  var workLine: CloudLaneStatusLine?
  if let work = instance?.laneWork, let unpushed = work.unpushed {
    let checked = work.checkedAt.map { "Checked \(cloudAgo($0, now: Date(timeIntervalSince1970: now / 1000)))" }
    if unpushed {
      alerts.append(.init(key: "work", text: "Some work isn't on GitHub yet", tone: .warn, detail: checked))
    } else {
      workLine = .init(key: "work", text: work.prState == "merged" ? "All work on GitHub · pull request merged" : "All work on GitHub", tone: .ok, detail: checked)
    }
  }

  let credits: CloudLaneStatusFact? = account.flatMap { account in
    guard let left = account.displayHoursLeftMilli else { return nil }
    let included = max(1, account.totalHoursMilli)
    return CloudLaneStatusFact(
      key: "credits",
      label: "Credits left",
      text: [words.amount(left), cloudPeriodChipText(account)].compactMap { $0 }.joined(separator: " · "),
      tone: cloudUsageLeftTone(Double(left) / Double(included) * 100)
    )
  }

  // What it costs when on, from the catalog's prices (both under Pricing v3), for a computer that isn't on now:
  // "4 credits a minute with ads · 5 with no ads", "Free with ads · 5 credits an hour with no ads", "Free", "2.5 credits an hour".
  // The new-computer line's words (`CloudStartWords`), so a size reads one price everywhere.
  // A second computer borrowed by a cloud-hosted chat runs at full price: omit ad pricing here.
  let rateAdWords = (isBorrowed && chatRunsOnCloudComputer) ? nil : adWords
  let rateWhenOn: String? = isMac
    ? offer.flatMap { $0.creditMilliPerMinute > 0 ? CloudStartWords.macPrice($0, words: words, ad: rateAdWords) : nil }
    : tier.map { CloudStartWords.linuxPrice($0, words: words, ad: rateAdWords) }
  let whenOn: (String) -> String = { "When on: \($0)" }

  // Stopped or asleep with nothing wrong: four short lines at most.
  if power == .asleep && unavailable == nil {
    let driveGb = instance?.mac?.drive?.sizeGb ?? offer?.driveGb
    let startText: String
    if isBorrowed {
      startText = isMac ? "Start it here or when the agent needs it." : "Wake it here or when the agent needs it."
    } else {
      startText = isMac ? "Your next message starts it." : "Your next message wakes it."
    }
    var restingLines: [CloudLaneStatusLine] = [
      // The state pill above already says Asleep or Stopped.
      .init(key: "state", text: "Not using credits."),
      .init(
        key: "kept",
        text: !isMac ? "Its files are kept."
          : driveGb.map { "Its \(cloudGbText($0)) GB drive is kept." } ?? "Its drive is kept."
      ),
      .init(
        key: "start",
        text: startText,
        detail: rateWhenOn.map(whenOn)
      ),
    ]
    if let unpushed = alerts.firstIndex(where: { $0.key == "work" }) { restingLines.append(alerts.remove(at: unpushed)) }
    if let credits { details.insert(.init(key: "credits", text: "\(credits.label): \(credits.text)", tone: credits.tone), at: 0) }
    return CloudLaneStatusModel(isMac: isMac, identity: identity, stateText: stateText, setup: nil, job: job, changing: changing, resting: true, price: nil, facts: [], restingLines: restingLines, alerts: alerts, details: details, tierId: tier?.id, workLine: workLine)
  }

  // The price now. Pricing v3: the server's price for this computer and its reason. Before it: the size's rate.
  var price: CloudLaneStatusPrice?
  // A computer that runs signed out still uses credits.
  if power == .awake || (signedOut && instance?.isAwake == true) {
    if let adWords, let listed = adWords.pricing.computer(instance?.id) {
      let now = CloudShownPrice(computer: listed, mac: isMac)
      let other = adWords.otherPrice(now)
      let why: String?
      if isBorrowed && chatRunsOnCloudComputer && !now.isAd && !now.onePrice && adWords.pricing.ads.available && adWords.pricing.ads.on && now.reason == "not_in_use" {
        why = "Full price: this chat's ads cover its own computer."
      } else {
        why = adWords.whyLine(now, timeText: timeText, inChat: inChat && !(isBorrowed && chatRunsOnCloudComputer))
      }
      price = CloudLaneStatusPrice(
        text: adWords.rateNow(now),
        other: other,
        why: why,
        reduced: other == nil ? nil : now.isAd
      )
    } else if adWords == nil, let rateWhenOn {
      price = CloudLaneStatusPrice(text: rateWhenOn)
    }
  } else if isMac {
    // A Mac costs something only while it is on: waiting, starting, stopping or a failed start say so.
    let idlePhase: CloudMacPhase? = power == .waking ? (macPhase == .queued ? .queued : .starting) : macPhase == .running ? .stopping : macPhase
    // A start says what is happening, then the price: nothing is charged before it is on.
    let idle = idlePhase == .starting ? "Starting. No credits until it is on." : cloudMacIdlePriceText(idlePhase)
    if let idle { price = CloudLaneStatusPrice(text: idle, why: rateWhenOn.map(whenOn)) }
  }

  var facts: [CloudLaneStatusFact] = []
  var run: (text: String?, lit: Bool) = (nil, false)
  var costTiles: [CloudTelemetryMeter] = []
  if power == .awake {
    let activity = live?.activity
    run = cloudRunLine(live, now: now)
    // The rate now, this run (newer servers) or this period, and the credits left with their runway.
    costTiles = cloudCostTiles(
      isMac: isMac,
      rate: price.map { ($0.text, $0.other) },
      live: live,
      usedMilli: instance?.usedMilli,
      account: account,
      words: words,
      now: now
    )
    if !changing {
      let stops: String
      if let activity, activity.busy != true, let sleepsAt = activity.sleepsAt {
        let minutes = Int(((sleepsAt - now) / 60_000).rounded())
        stops = isMac
          ? (minutes >= 1 ? "Idle. Stops in \(cloudMinutesWords(minutes))." : "Idle. Stopping soon.")
          : (minutes >= 1 ? "Idle. Sleeps in \(cloudMinutesWords(minutes))." : "Idle. Going to sleep soon.")
      } else if isMac {
        // An older server's offer has no `stopAfterIdleMinutes`: desktop's words for it.
        stops = offer?.stopAfterIdleMinutes.map { "Stops \(cloudMinutesWords($0)) after work ends." }
          ?? "Stops a few minutes after work ends."
      } else {
        stops = "Sleeps soon after work ends."
      }
      facts.append(.init(key: "stops", label: "When work stops", text: stops))
    }
  } else if let credits, power != .trouble {
    details.insert(.init(key: "credits", text: "\(credits.label): \(credits.text)", tone: credits.tone), at: 0)
  }

  return CloudLaneStatusModel(isMac: isMac, identity: identity, stateText: stateText, setup: shownSetup, job: job, changing: changing, resting: false, price: price, facts: facts, restingLines: [], alerts: alerts, details: details, tierId: tier?.id, run: run.text, agentsLit: run.lit, costTiles: costTiles, workLine: workLine)
}
