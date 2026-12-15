import SwiftUI

// The Cloud iPhone's card: its hero, the even 2x2 grid while it runs
// (desktop's sheet: Session, Idle stop, Phone time left, In this chat), and
// its inspector. Never a provider's name: only what the phone is and can do.

/// The Cloud iPhone's hero: the device, its state, the run (or the credits
/// left while off) and why it has its price.
func cloudIphoneHero(_ status: CloudIphoneStatus, reason: String?, creditsLeft: String?, perMinuteMilli: Double = 0, words: CloudBalanceWords? = nil, now: Date = Date()) -> CloudMachineHero {
  let phone = status.phone
  let nowMs = now.timeIntervalSince1970 * 1000
  let stateText: String
  let tone: ADEKitTone
  if status.isReady {
    stateText = "Running"
    tone = .ok
  } else if status.isStarting {
    stateText = phone?.queueUntil.map { $0 > nowMs } == true ? "Waiting" : "Starting"
    tone = .warn
  } else {
    stateText = "Off"
    tone = .neutral
  }
  var run: [String] = []
  if status.isReady, let readyAt = phone?.readyAt {
    let upMs = min(CloudIphoneRunGrid.maxSeconds * 1000, max(0, nowMs - readyAt))
    run.append("Up \(cloudUptimeText(upMs))")
    // What this run cost so far at the rate now: an estimate (the account counts it).
    if let words, perMinuteMilli > 0 { run.append("\(words.approxAmount(perMinuteMilli * upMs / 60_000)) this run") }
  }
  if status.isReady, cloudIphonePersonDriving(phone, now: now) { run.append("You're driving") }
  if !status.isReady, let creditsLeft { run.append(creditsLeft) }
  return CloudMachineHero(
    kind: .iphone,
    device: phone?.device ?? "iphone",
    title: cloudIphoneDeviceName(phone?.device),
    stateText: stateText,
    stateTone: tone,
    run: run.isEmpty ? nil : run.joined(separator: " · "),
    agentsLit: status.isReady && !cloudIphonePersonDriving(phone, now: now) && status.lastActivityAt != nil,
    note: reason
  )
}

/// A person opened the phone's controls within its idle window: they drive it now.
func cloudIphonePersonDriving(_ phone: CloudIphoneStatus.Phone?, now: Date) -> Bool {
  guard let personAt = phone?.personAt else { return false }
  return now.timeIntervalSince1970 * 1000 - personAt < Double(cloudIphoneIdleMinutes(phone) * 60_000)
}

/// Seconds until the idle stop: the server's idle time after the last use
/// this brain or a person made of it. Nil when no use is known (another
/// machine may use it).
func cloudIphoneIdleLeft(status: CloudIphoneStatus, phone: CloudIphoneStatus.Phone, now: Date) -> Double? {
  guard let last = [status.lastActivityAt, phone.personAt].compactMap({ $0 }).max() else { return nil }
  let idleSeconds = Double(cloudIphoneIdleMinutes(phone) * 60)
  return max(0, (last + idleSeconds * 1000 - now.timeIntervalSince1970 * 1000) / 1000)
}

/// "Xcode 27.2 · iOS 27.2 · Builds before the phone": what its builds use, in one line.
func cloudIphoneToolchainLine(_ toolchain: CloudIphoneStatus.Toolchain?) -> String? {
  guard let toolchain else { return nil }
  let parts = [
    toolchain.xcode.map { "Xcode \($0)" },
    toolchain.sdk,
    toolchain.buildsBeforePhone ? "Builds before the phone" : "Builds on the phone",
  ].compactMap { $0 }
  return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

/// "XCTest runs", "Performance traces", for an ability's id.
func cloudIphoneAbilityWord(_ ability: String) -> String {
  switch ability {
  case "tests": return "XCTest runs"
  case "uninstall": return "Uninstall apps"
  case "storekit": return "StoreKit testing"
  case "locale": return "Language and region"
  case "timezone": return "Time zone"
  case "statusBar": return "Status bar overrides"
  case "launchEnv": return "Launch settings"
  case "foldBook": return "Fold to book"
  case "perf": return "Performance traces"
  case "shake": return "Shake"
  case "orientation": return "Rotation"
  case "pinch": return "Pinch"
  case "metal": return "Metal shaders"
  case "expo": return "Expo app builds"
  default: return ability
  }
}

/// While the phone runs, in an even 2x2 grid: how long of its 2 hours it has
/// run, when it stops with nothing to do (the server's idle time, never a
/// fixed number), the phone time the credits leave, and this chat's use.
struct CloudIphoneRunGrid: View {
  let status: CloudIphoneStatus
  let minutes: CloudIphoneStatus.Minutes?
  let phone: CloudIphoneStatus.Phone
  let now: Date
  let perMinuteMilli: Double
  /// "242 credits": the account's credits left, when read.
  let creditsLeft: String?
  let words: CloudBalanceWords

  /// A phone's longest run (seconds).
  static let maxSeconds: Double = 2 * 60 * 60
  /// The idle stop counts in seconds this close to it, and warns.
  static let countdownSeconds: Double = 90

  var body: some View {
    CloudTelemetryStrip(meters: tiles, columns: 2)
  }

  private var tiles: [CloudTelemetryMeter] {
    var tiles: [CloudTelemetryMeter] = []
    let nowMs = now.timeIntervalSince1970 * 1000
    if let readyAt = phone.readyAt {
      let up = min(Self.maxSeconds, max(0, (nowMs - readyAt) / 1000))
      let value = cloudUptimeText(up * 1000)
      tiles.append(CloudTelemetryMeter(key: "session", label: "Session", value: value, detail: "of 2h max", fraction: up / Self.maxSeconds, spoken: "Session: \(value) of 2 hours max"))
    }
    let idleMinutes = cloudIphoneIdleMinutes(phone)
    let idleRule = "after \(idleMinutes) min with no input"
    if let left = cloudIphoneIdleLeft(status: status, phone: phone, now: now) {
      // Taps on the phone itself reach no read here, so past the deadline
      // with the phone still on, someone may be using it: no alarm, no claim.
      let value = left <= 0 ? "Any moment" : "in \(Self.span(left))"
      tiles.append(CloudTelemetryMeter(
        key: "idle",
        label: "Idle stop",
        value: value,
        detail: idleRule,
        fraction: left / Double(idleMinutes * 60),
        tone: left > 0 && left < Self.countdownSeconds ? .warn : .neutral,
        spoken: "Idle stop \(value), \(idleRule)"
      ))
    } else {
      tiles.append(CloudTelemetryMeter(key: "idle", label: "Idle stop", value: "\(idleMinutes) min", detail: "with no input", spoken: "Idle stop after \(idleMinutes) minutes with no input"))
    }
    if let minutes, perMinuteMilli > 0 {
      let rate = "\(words.approx(perMinuteMilli)) \(words.approx(perMinuteMilli) == "1" ? "credit" : "credits")/min"
      let sub = [creditsLeft, rate].compactMap { $0 }.joined(separator: " · ")
      tiles.append(CloudTelemetryMeter(
        key: "left",
        label: "Phone time left",
        value: "~\(minutes.left) min",
        detail: sub,
        tone: minutes.left <= 0 ? .crit : .neutral,
        spoken: "Phone time left: about \(minutes.left) minutes, \(sub)"
      ))
    }
    if let use = status.chatUse, use.phones > 0 {
      let value = "\(use.partial ? "≥ " : "")\(cloudUptimeText(use.minutes * 60_000))"
      let phones = use.phones == 1 ? "1 phone" : "\(use.phones) phones"
      tiles.append(CloudTelemetryMeter(key: "chat", label: "In this chat", value: value, detail: phones, spoken: "In this chat: \(value) on \(phones)"))
    }
    return tiles
  }

  /// "4m 45s", "45s", "12m".
  static func span(_ seconds: Double) -> String {
    let whole = Int(seconds.rounded(.down))
    if whole < 60 { return "\(whole)s" }
    if seconds < countdownSeconds * 2 { return "\(whole / 60)m \(whole % 60)s" }
    return "\(Int((seconds / 60).rounded(.up)))m"
  }
}

/// The run grid's clock: every 15 s, then every second from 90 s before the
/// idle stop (the countdown), so it ticks in seconds on time. With no
/// deadline it ticks every 15 s.
struct CloudIdleCountdownSchedule: TimelineSchedule {
  let deadline: Date?

  func entries(from startDate: Date, mode: TimelineScheduleMode) -> AnyIterator<Date> {
    var next = startDate
    let countdownFrom = deadline.map { $0.addingTimeInterval(-CloudIphoneRunGrid.countdownSeconds) }
    return AnyIterator {
      let current = next
      if let countdownFrom, let deadline, current >= countdownFrom, current <= deadline {
        next = current.addingTimeInterval(1)
      } else if let countdownFrom, current < countdownFrom {
        next = min(current.addingTimeInterval(15), countdownFrom)
      } else {
        next = current.addingTimeInterval(15)
      }
      return current
    }
  }
}

/// The phone's inspector: its builds, what it can and can't do, and this
/// period's recent runs. Shown with no phone running.
struct CloudIphoneInspector: View {
  let status: CloudIphoneStatus
  let minutes: CloudIphoneStatus.Minutes?
  let words: CloudBalanceWords
  @State private var open = false

  var body: some View {
    if !status.abilities.isEmpty || !status.recent.isEmpty || !status.toolchains.isEmpty {
      CloudInspectorDisclosure(title: "Phone inspector", open: $open) {
        VStack(alignment: .leading, spacing: 12) {
          CloudInspectorGrid(facts: facts)
          let runs = status.recent.filter { $0.startedAt != nil }.prefix(CloudMachineCardLimits.listedFiles)
          if !runs.isEmpty {
            Text("Recent runs").font(.footnote.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
            VStack(alignment: .leading, spacing: 6) {
              ForEach(Array(runs.enumerated()), id: \.offset) { _, use in
                HStack(spacing: 8) {
                  Text(cloudIphoneDeviceName(use.device)).font(.footnote).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
                  Spacer(minLength: 6)
                  Text("\(Date(timeIntervalSince1970: (use.startedAt ?? 0) / 1000).formatted(date: .abbreviated, time: .shortened)) · \(use.endedAt == nil ? "running, " : "")\(use.minutes) min")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(ADEColor.textSecondary)
                    .lineLimit(1)
                }
                .accessibilityElement(children: .combine)
              }
            }
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.bottom, 12)
      }
    }
  }

  private var facts: [CloudInspectorFact] {
    var facts: [CloudInspectorFact] = []
    if let line = cloudIphoneToolchainLine(status.toolchains.first) { facts.append(.init(key: "builds", label: "Builds", value: line)) }
    if !status.abilities.isEmpty { facts.append(.init(key: "can", label: "Can do", value: status.abilities.map(cloudIphoneAbilityWord).joined(separator: ", "))) }
    let lacks = Array(Set(status.lacks + (status.toolchains.first?.lacks ?? []))).sorted()
    if !lacks.isEmpty { facts.append(.init(key: "lacks", label: "Can't do", value: lacks.map(cloudIphoneAbilityWord).joined(separator: ", "))) }
    if let minutes { facts.append(.init(key: "left", label: words.title, value: words.phoneLeft(minutes).text)) }
    return facts
  }
}

#if DEBUG
/// A DEBUG preview's phone screen: a home screen in the dusk palette, so a
/// preview screenshot shows a phone, not an empty black box.
struct CloudIphonePreviewScreen: View {
  private static let tiles: [Color] = [
    CloudBrandColor.violet, CloudBrandColor.rose, CloudBrandColor.lamp, Color(red: 0.25, green: 0.62, blue: 0.95),
    Color(red: 0.30, green: 0.78, blue: 0.55), CloudBrandColor.violetLight, CloudBrandColor.roseLight, Color(red: 0.95, green: 0.55, blue: 0.25),
    Color(red: 0.45, green: 0.45, blue: 0.95), Color(red: 0.2, green: 0.7, blue: 0.7), CloudBrandColor.lampHot, Color(red: 0.85, green: 0.3, blue: 0.5),
  ]

  var body: some View {
    GeometryReader { proxy in
      let side = proxy.size.width / 6
      ZStack {
        LinearGradient(colors: [Color(red: 0.09, green: 0.08, blue: 0.26), Color(red: 0.42, green: 0.14, blue: 0.36)], startPoint: .top, endPoint: .bottom)
        VStack(spacing: side * 0.45) {
          Text("9:41").font(.system(size: side * 0.9, weight: .semibold)).foregroundStyle(.white.opacity(0.92))
          LazyVGrid(columns: Array(repeating: GridItem(.fixed(side), spacing: side * 0.35), count: 4), spacing: side * 0.35) {
            ForEach(Array(Self.tiles.enumerated()), id: \.offset) { _, color in
              RoundedRectangle(cornerRadius: side * 0.24, style: .continuous).fill(color.gradient).frame(width: side, height: side)
            }
          }
          Spacer()
        }
        .padding(.top, side)
      }
    }
    .accessibilityHidden(true)
  }
}
#else
/// Release builds have no preview screen; the sheet never draws it there.
struct CloudIphonePreviewScreen: View {
  var body: some View { Color.black }
}
#endif
