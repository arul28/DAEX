import SwiftUI

// The machine card's numbers and words, shared by the lane status sheet, the
// computer page and the Cloud iPhone sheet: the live meters, the cost tiles,
// the run line, the inspector's facts, the Mac's lifecycle step and the one
// live-status poll. Plain values; the views are in `CloudMachineCard.swift`.

/// The card's fixed numbers, named once.
enum CloudMachineCardLimits {
  /// While a card is open, the app is in front and the computer is on (the
  /// lane sheet: or starting), its status is read again this often (seconds).
  static let liveRefreshSeconds: Double = 12
  /// The newest readings a sparkline draws.
  static let historySamples = 40
  /// The disk's parts a legend shows; the rest are "Other".
  static let legendParts = 3
  /// The ignored files a card lists before "And N more".
  static let listedFiles = 6
  /// A Mac drive over this much (GB) can make the Mac slower to start.
  static let macSlowStartGb: Double = 10
  /// The server's disk step (`DISK_STEP_GB`) when the catalog doesn't say.
  static let defaultDiskStepGb = 4
}

// MARK: - Credits

extension CloudBalanceWords {
  /// Shown credits from thousandths, for an estimate: tenths under 10
  /// ("2.3", "9.6"), whole credits from 10 ("438", "1,240").
  func approx(_ milli: Double) -> String {
    let credits = max(0, milli) * Double(max(1, scale)) / 1000
    if credits < 10 {
      return ((credits * 10).rounded() / 10).formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))
    }
    return Int(credits.rounded()).formatted(.number.locale(Locale(identifier: "en_US")))
  }

  /// "~2.3 credits", "1 credit": an amount as an estimate.
  func approxAmount(_ milli: Double, estimated: Bool = true) -> String {
    let number = approx(milli)
    return "\(estimated ? "~" : "")\(number) \(number == "1" ? "credit" : "credits")"
  }
}

/// "~438h", "~25m": how long `leftMilli` lasts at `rateMilliPerHour`. Nil at no rate.
func cloudRunway(leftMilli: Double, rateMilliPerHour: Double) -> String? {
  guard rateMilliPerHour > 0, leftMilli.isFinite else { return nil }
  let hours = max(0, leftMilli) / rateMilliPerHour
  if hours < 1 { return "~\(max(0, Int((hours * 60).rounded(.down))))m" }
  return "~\(Int(hours.rounded(.down)).formatted(.number.locale(Locale(identifier: "en_US"))))h"
}

// MARK: - What it is and its run

/// "Linux · X-Large · 4 CPU · 16 GB", "Mac · 6 CPU · 8 GB": one title on every surface.
func cloudMachineIdentity(isMac: Bool, sizeLabel: String?, cpu: Int?, memoryGb: Double?, moving: Bool = false) -> String {
  let shape = [sizeLabel, cpu.map { "\($0) CPU" }, memoryGb.map { "\(cloudGbText($0)) GB" }].compactMap { $0 }.joined(separator: " · ")
  return [isMac ? "Mac" : "Linux", shape.isEmpty ? nil : (moving ? "now \(shape)" : shape)].compactMap { $0 }.joined(separator: " · ")
}

/// "Up 18m · 1 agent running": the run of an awake computer from its status
/// read, and whether agents work now (its dot is lamp gold). Nil text with no read.
func cloudRunLine(_ live: CloudComputerLiveStatus?, now: Double) -> (text: String?, lit: Bool) {
  var parts: [String] = []
  var lit = false
  if let since = live?.awakeSince, since <= now { parts.append("Up \(cloudUptimeText(now - since))") }
  if let activity = live?.activity, activity.busy == true {
    let agents = activity.runningAgents ?? 0
    // Busy with no agent: recent use, setup, a command or a timer due soon; the report names none.
    parts.append(agents > 0 ? (agents == 1 ? "1 agent running" : "\(agents) agents running") : "In use")
    lit = agents > 0
  }
  return (parts.isEmpty ? nil : parts.joined(separator: " · "), lit)
}

/// The cost tiles under the meters, in their columns: the rate now, this run
/// (or this period), and the credits left with how long they last at this rate.
func cloudCostTiles(
  isMac: Bool,
  rate: (text: String, other: String?)?,
  live: CloudComputerLiveStatus?,
  usedMilli: Int?,
  account: CloudPhoneAccount?,
  words: CloudBalanceWords,
  now: Double
) -> [CloudTelemetryMeter] {
  var tiles: [CloudTelemetryMeter] = []
  if let rate {
    let sub = rate.other ?? (isMac ? "while it is on" : "while awake")
    tiles.append(CloudTelemetryMeter(key: "rate", label: "Rate now", value: rate.text, detail: sub, spoken: "Rate now: \(rate.text), \(sub)"))
  }
  if let accrued = live?.runCost?.accruedMilli {
    let estimated = live?.runCost?.estimated ?? true
    let value = words.approxAmount(accrued, estimated: estimated)
    let label = estimated ? "This run (estimate)" : "This run"
    let over = live?.awakeSince.map { "over \(cloudUptimeText(max(0, now - $0)))" }
    tiles.append(CloudTelemetryMeter(key: "run", label: label, value: value, detail: over, spoken: "\(label): \(value)\(over.map { ", \($0)" } ?? "")"))
  } else if let usedMilli {
    let value = words.amount(usedMilli)
    tiles.append(CloudTelemetryMeter(key: "run", label: "This period", value: value, detail: "by this computer", spoken: "This period: \(value) by this computer"))
  }
  if let account, !account.needsGitHubForFreeCredits {
    let left = account.hoursLeftMilli
    let included = max(1, account.hours.includedMilli)
    let share = Double(left) / Double(included)
    let runway = live?.runCost?.rateMilliPerHour.flatMap { cloudRunway(leftMilli: Double(left), rateMilliPerHour: $0) }
    let sub = runway.map { "\($0) at this rate" } ?? cloudPeriodChipText(account)
    let tone: ADEKitTone = share <= 0.05 ? .crit : share <= 0.2 ? .warn : .neutral
    let value = words.amount(left)
    tiles.append(CloudTelemetryMeter(key: "left", label: "Credits left", value: value, detail: sub, fraction: min(1, max(0, share)), tone: tone, spoken: "Credits left: \(value)\(sub.map { ", \($0)" } ?? "")"))
  }
  return tiles
}

// MARK: - Meters

/// A verdict's tone: `pressure` warns, `critical` is critical.
func cloudVerdictTone(_ verdict: String?) -> ADEKitTone {
  switch verdict {
  case "critical": return .crit
  case "pressure": return .warn
  default: return .neutral
  }
}

/// "Healthy", "Under pressure", "Critical" for the inspector.
func cloudVerdictWord(_ verdict: String?) -> String? {
  switch verdict {
  case "healthy": return "Healthy"
  case "pressure": return "Under pressure"
  case "critical": return "Critical"
  default: return nil
  }
}

/// "6.4 GB", "18 GB": a meter's size.
private func cloudMeterGb(_ gb: Double) -> String {
  let shown = gb >= 10 ? gb.rounded() : (gb * 10).rounded() / 10
  return "\(shown.formatted(.number.precision(.fractionLength(0...1)).grouping(.never))) GB"
}

/// One column of the disk legend: a part (or "Other"), its size, its share of the disk.
struct CloudDiskLegendPart: Equatable, Identifiable {
  let label: String
  let gb: Double
  let share: Double
  let clearable: Bool
  var id: String { label }
}

/// The disk's parts for the legend and its bar: the largest few, then the
/// rest as "Other", each as a share of the whole disk.
func cloudDiskLegend(_ usage: CloudPhoneMachine.DiskUsage?, limitGb: Double) -> [CloudDiskLegendPart] {
  guard let usage, limitGb > 0 else { return [] }
  let parts = usage.items.filter { $0.gb > 0 }.sorted { $0.gb > $1.gb }
  guard !parts.isEmpty else { return [] }
  let shown = parts.prefix(CloudMachineCardLimits.legendParts)
  var legend = shown.map { CloudDiskLegendPart(label: $0.label, gb: $0.gb, share: $0.gb / limitGb, clearable: $0.clearable == true) }
  let rest = parts.dropFirst(CloudMachineCardLimits.legendParts)
  if !rest.isEmpty {
    let gb = rest.reduce(0) { $0 + $1.gb }
    legend.append(CloudDiskLegendPart(label: "Other", gb: gb, share: gb / limitGb, clearable: rest.contains { $0.clearable == true }))
  }
  return legend
}

/// The live meters of an awake computer, from its status read and the
/// account's list (never a wake): CPU with its history, memory, and the disk
/// (a Mac: its drive, with the slow-start mark). A meter with no reading is
/// left out, so an older server shows only what it sends.
func cloudTelemetryMeters(live: CloudComputerLiveStatus?, instance: CloudServerInstance?, isMac: Bool) -> [CloudTelemetryMeter] {
  var meters: [CloudTelemetryMeter] = []
  let gib = 1024.0 * 1024 * 1024
  let verdicts = live?.verdicts

  if let cpu = live?.cpu, let percent = cpu.percent {
    let shown = Int(min(100, max(0, percent)).rounded())
    let cores = cpu.cores.map { $0 == 1 ? "1 core" : "\($0) cores" }
    meters.append(CloudTelemetryMeter(
      key: "cpu",
      label: "CPU",
      value: "\(shown)%",
      detail: cores,
      fraction: min(1, max(0, percent / 100)),
      history: cpu.history.suffix(CloudMachineCardLimits.historySamples).map { min(1, max(0, $0.value / 100)) },
      tone: cloudVerdictTone(verdicts?.cpu),
      spoken: "CPU \(shown) percent\(cores.map { ", \($0)" } ?? "")"
    ))
  }

  if let memory = live?.memoryUsage, let used = memory.usedBytes, let limit = memory.limitBytes, limit > 0 {
    meters.append(CloudTelemetryMeter(
      key: "memory",
      label: "Memory",
      value: cloudMeterGb(min(used, limit) / gib),
      detail: "of \(cloudMeterGb(limit / gib))",
      fraction: min(1, used / limit),
      history: memory.history.suffix(CloudMachineCardLimits.historySamples).map { min(1, max(0, $0.value / limit)) },
      tone: cloudVerdictTone(verdicts?.memory ?? live?.memory),
      spoken: "Memory \(cloudMeterGb(min(used, limit) / gib)) of \(cloudMeterGb(limit / gib)) used"
    ))
  }

  var usedGb: Double?
  var limitGb: Double?
  if let used = live?.disk?.usedBytes, let limit = live?.disk?.limitBytes, limit > 0 {
    usedGb = used / gib
    limitGb = limit / gib
  } else if isMac, let report = instance?.mac?.drive?.live, report.totalBytes > 0 {
    usedGb = report.usedBytes / gib
    limitGb = report.totalBytes / gib
  } else if !isMac, let total = instance?.diskUsage?.totalGb, let limit = instance?.resources?.disk, limit > 0 {
    usedGb = total
    limitGb = limit
  }
  if let usedGb, let limitGb {
    let label = isMac ? "Drive" : "Disk"
    let fraction = min(1, usedGb / limitGb)
    let left = max(0, 100 - fraction * 100)
    let tone: ADEKitTone = verdicts?.disk.map(cloudVerdictTone) ?? (left <= 5 ? .crit : left <= 20 ? .warn : .neutral)
    let shares = isMac ? [] : cloudDiskLegend(instance?.diskUsage, limitGb: limitGb).map(\.share)
    let slowStart = CloudMachineCardLimits.macSlowStartGb
    meters.append(CloudTelemetryMeter(
      key: "disk",
      label: label,
      value: cloudMeterGb(min(usedGb, limitGb)),
      detail: "of \(cloudMeterGb(limitGb))",
      fraction: fraction,
      segments: shares.isEmpty ? [fraction] : shares,
      tick: isMac && limitGb > slowStart ? slowStart / limitGb : nil,
      tone: tone,
      spoken: "\(label) \(cloudMeterGb(min(usedGb, limitGb))) of \(cloudMeterGb(limitGb)) used"
    ))
  }
  return meters
}

// MARK: - Inspector

/// The inspector's facts every surface shows, from the status read and the
/// account's list: the verdicts, restarts, image, dates and the ids to copy.
func cloudLiveInspectorFacts(live: CloudComputerLiveStatus?, instance: CloudServerInstance?, now: Date) -> [CloudInspectorFact] {
  var facts: [CloudInspectorFact] = []
  let verdicts = live?.verdicts
  let rows: [(String, String, String?)] = [
    ("overall", "Overall", verdicts?.overall),
    ("cpu", "CPU", verdicts?.cpu),
    ("memory", "Memory", verdicts?.memory ?? live?.memory),
    ("disk", "Disk", verdicts?.disk),
  ]
  for (key, label, verdict) in rows {
    if let word = cloudVerdictWord(verdict) { facts.append(.init(key: key, label: label, value: word, tone: cloudVerdictTone(verdict))) }
  }
  if let restarts = live?.restarts {
    facts.append(.init(key: "restarts", label: "Restarts", value: restarts == 0 ? "None this run" : "\(restarts) this run", tone: restarts > 0 ? .warn : .neutral))
  }
  if let version = instance?.templateVersion {
    let target = instance?.targetTemplate.map { $0 != version ? " · \($0) is out" : " · up to date" } ?? ""
    facts.append(.init(key: "image", label: "Image", value: "\(version)\(target)"))
  }
  if let created = instance?.created {
    facts.append(.init(key: "created", label: "Created", value: Date(timeIntervalSince1970: created).formatted(date: .abbreviated, time: .shortened)))
  }
  if let active = instance?.lastActiveAt { facts.append(.init(key: "active", label: "Last active", value: cloudAgo(active, now: now))) }
  if let id = instance?.id { facts.append(.init(key: "instance", label: "Instance ID", value: id, copyable: true)) }
  if let key = instance?.machineKey { facts.append(.init(key: "machine", label: "Machine key", value: key, copyable: true)) }
  return facts
}

// MARK: - A Mac's way up and down

/// A Mac's place on its lifecycle rail while it moves: waiting for a free
/// Mac, starting, or saving its drive. Nil once it is on or stopped (and for
/// a failed start or a lost drive): the rail shows only a move.
enum CloudMacLifecycleStep: Int, CaseIterable {
  case queue, booting, on, drive

  init?(moving phase: CloudMacPhase?) {
    switch phase {
    case .queued?: self = .queue
    case .starting?: self = .booting
    case .stopping?: self = .drive
    default: return nil
    }
  }

  /// The rail's words; the last step reads "Saving drive" while it saves.
  func label(saving: Bool) -> String {
    switch self {
    case .queue: return "Queue"
    case .booting: return "Booting"
    case .on: return "On"
    case .drive: return saving ? "Saving drive" : "Drive vaulted"
    }
  }
}

// MARK: - The live poll

/// Failed open-card status reads this run (desktop's `reportCloudPollFailure`):
/// the cards read every 12 s, so Sentry gets the 1st, 10th, 100th… failure,
/// not every one. The card keeps its last answer or says the read failed.
@MainActor
enum CloudPollFailures {
  private static var count = 0

  static func report(_ error: Error, area: String) {
    count += 1
    CrashReporting.breadcrumb(area, message: "status_refresh_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
    let power = (log10(Double(count))).rounded()
    guard count == Int(pow(10, power)) else { return }
    CrashReporting.capture(error, context: ["area": "cloud.open_card_read", "failures_this_run": "\(count)"])
  }
}

/// What a poll's read says next: read again later, or stop (the server has no
/// status route, so asking again can't help).
enum CloudLivePollNext { case again, stop }

extension View {
  /// Reads a computer's live status every `CloudMachineCardLimits.liveRefreshSeconds`
  /// while `active` (on or starting) and the app is in front. `immediate`
  /// reads once at the start too. Closing the view, leaving the app or a rest
  /// ends it; nothing runs while the card is closed.
  func cloudLiveStatusPoll(id: String, active: Bool, immediate: Bool, read: @escaping @MainActor () async -> CloudLivePollNext) -> some View {
    modifier(CloudLiveStatusPoll(id: id, active: active, immediate: immediate, read: read))
  }
}

private struct CloudLiveStatusPoll: ViewModifier {
  let id: String
  let active: Bool
  let immediate: Bool
  let read: @MainActor () async -> CloudLivePollNext
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    content.task(id: "\(id)#\(active)#\(scenePhase == .active)") {
      guard active, scenePhase == .active else { return }
      if immediate, await read() == .stop { return }
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(CloudMachineCardLimits.liveRefreshSeconds)) } catch { return }
        guard !Task.isCancelled else { return }
        if await read() == .stop { return }
      }
    }
  }
}
