import Combine
import SwiftUI

/// The account's provider sign-ins on the phone (Cloud 4): the mirror of the
/// desktop's `settings/providers/cloud/*` (`adeCloudSignInModel.ts`,
/// `adeCloudPageModel.ts`, `SignInAccountCard.tsx`, `ProviderSignInsPanel.tsx`).
/// The status it reads is `Services/ProviderLoginsPhoneStatus.swift`; the ADE
/// Cloud page's card (`CloudSignIns.tsx`) is `Views/Cloud/CloudSignInsCard.swift`.
///
/// One read, `providerLogins.status`, on the machine the phone drives: the
/// account part (each sign-in, the computer it came from, whether ADE Cloud
/// uses it) is the same from any of the person's machines, and "In use here"
/// is that machine's own. The writes (`use`, `setCloud`, `setCloudAll`) are
/// account-wide and go to the same machine; only a controlling phone sends
/// them. Nothing here wakes a cloud computer.

// MARK: - Words

/// "From Mac Studio (this computer) · Nov 10" (K5).
func providerSignInSourceLine(_ signIn: ProviderLoginsPhoneStatus.SignIn) -> String {
  let source = "From \(signIn.origin.label)\(signIn.origin.thisComputer ? " (this computer)" : "")"
  guard let captured = providerSignInDate(signIn.capturedAt) else { return source }
  return "\(source) · \(providerSignInDay(captured))"
}

/// "Renewed by cloud-a 5 min ago" (K6), for a sign-in that renews.
func providerSignInRenewedLine(_ signIn: ProviderLoginsPhoneStatus.SignIn, now: Date = Date()) -> String? {
  guard signIn.renewal == "renewing", let by = signIn.renewedBy, let at = providerSignInDate(signIn.renewedAt) else { return nil }
  return "Renewed by \(by) \(cloudAgo(at.timeIntervalSince1970 * 1000, now: now))"
}

/// "cloud-a renews it while Mac Studio is off."
func providerSignInRenewsNowLine(_ signIn: ProviderLoginsPhoneStatus.SignIn) -> String? {
  guard let renews = signIn.renewsNow, renews.cloudComputer, !renews.thisComputer else { return nil }
  return "\(renews.label) renews it while \(signIn.origin.thisComputer ? "this computer" : signIn.origin.label) is off."
}

private let providerSignInDateLock = NSLock()
private let providerSignInFractionalISO: ISO8601DateFormatter = {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter
}()
private let providerSignInStandardISO: ISO8601DateFormatter = {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime]
  return formatter
}()

private func providerSignInDate(_ iso: String?) -> Date? {
  guard let iso else { return nil }
  providerSignInDateLock.lock()
  defer { providerSignInDateLock.unlock() }
  return providerSignInFractionalISO.date(from: iso) ?? providerSignInStandardISO.date(from: iso)
}

private func providerSignInDay(_ date: Date) -> String {
  if Calendar.current.isDateInToday(date) { return "today" }
  if Calendar.current.isDateInYesterday(date) { return "yesterday" }
  return date.formatted(.dateTime.month(.abbreviated).day())
}

// MARK: - ADE Cloud as a place

/// One provider's tile for ADE Cloud: its status word, the account, and one
/// line on how the sign-in got there (`adeCloudTile`, in the phone's words).
struct ProviderCloudTile: Identifiable, Equatable {
  enum State: Equatable { case signedIn, notSignedIn, off }

  let provider: String
  let label: String
  let state: State
  let account: String?
  /// "From Mac Studio", "Cloud pass", "Saved key", "Sign in on the cloud computer".
  let source: String
  /// The sign-in in use, for its switch; nil when there is none to switch.
  let signIn: ProviderLoginsPhoneStatus.SignIn?

  var id: String { provider }

  var word: String {
    switch state {
    case .signedIn: return "Signed in"
    case .notSignedIn: return "Not signed in"
    case .off: return "Off"
    }
  }

  var tone: ADEKitTone {
    switch state {
    case .signedIn: return .ok
    case .notSignedIn: return .warn
    case .off: return .neutral
    }
  }
}

/// The providers ADE Cloud can use, in the desktop's order.
let providerCloudCatalogue: [String] = [
  "claude", "codex", "cursor", "droid", "copilot", "opencode", "pi", "qwen", "kimi", "grok", "devin", "antigravity", "muse",
]

func providerCloudTiles(_ status: ProviderLoginsPhoneStatus) -> [ProviderCloudTile] {
  providerCloudCatalogue.map { provider in providerCloudTile(provider, status: status) }
}

func providerCloudTile(_ provider: String, status: ProviderLoginsPhoneStatus) -> ProviderCloudTile {
  let label = workProviderSignInLabel(provider)
  func tile(_ state: ProviderCloudTile.State, _ account: String?, _ source: String, _ signIn: ProviderLoginsPhoneStatus.SignIn? = nil) -> ProviderCloudTile {
    ProviderCloudTile(provider: provider, label: label, state: state, account: account, source: source, signIn: signIn)
  }
  if !status.cloud.enabled {
    return tile(.off, nil, "Your sign-ins aren't shared with \(Brand.cloudName)")
  }
  if provider == "claude" {
    // Claude's own login is never carried: ADE Cloud uses a Claude pass.
    switch providerCloudClaudePassNeed(status) {
    case .ended(let at):
      return tile(.notSignedIn, nil, providerCloudPassEndedLine(at))
    case .off:
      return tile(.notSignedIn, nil, "Off for \(Brand.cloudName)")
    case .noPass, nil:
      break
    }
    let passes = (status.claudePasses ?? []).filter { $0.unreadable != true && $0.on != false && $0.state != "ended" }
    if let pass = passes.first(where: { $0.newChats == true }) ?? passes.first {
      let ends = pass.endsInDays.map { $0 <= 14 ? ". Ends in \(max(0, Int($0))) days" : "" } ?? ""
      return tile(.signedIn, pass.email ?? pass.label, "Cloud pass\(ends)")
    }
    return tile(.notSignedIn, nil, "Approve a Claude pass in the \(Brand.name) desktop app")
  }
  if status.cloud.inUse[provider] == "key" {
    return tile(.signedIn, nil, "Saved key")
  }
  let cards = status.cards(for: provider)
  if let inUse = cards.first(where: \.inUseOnCloud) {
    return tile(.signedIn, inUse.email, "From \(inUse.origin.label)", inUse)
  }
  if provider == "copilot", status.provider(provider)?.gitHubLogin == true {
    return tile(.signedIn, nil, "Uses your GitHub login")
  }
  if status.provider(provider)?.carry == "fallback" {
    return tile(.notSignedIn, nil, "Sign in on the cloud computer, or use a key")
  }
  if !cards.isEmpty {
    return tile(.notSignedIn, nil, "Every sign-in is off for \(Brand.cloudName)")
  }
  return tile(.notSignedIn, nil, "Sign in on any of your computers")
}

/// Why ADE Cloud has no Claude pass that works, from the account's passes
/// (desktop `claudeTile` rows C1, C5 and C6).
enum ProviderCloudClaudePassNeed: Equatable {
  /// C1: the account has no Claude pass.
  case noPass
  /// C5: Claude ended every pass. The date is when the newest one ended.
  case ended(at: Date?)
  /// C6: no pass that still works is on for ADE Cloud.
  case off
}

/// What ADE Cloud lacks to run Claude, or nil when a pass works or the phone
/// can't tell (an older brain, a pass it can't read). Only a definite answer
/// may hold a send. Sign-ins switched off for ADE Cloud are checked by the
/// caller: that is a choice, not a missing pass.
func providerCloudClaudePassNeed(_ status: ProviderLoginsPhoneStatus) -> ProviderCloudClaudePassNeed? {
  guard let passes = status.claudePasses else { return nil }
  if passes.isEmpty { return .noPass }
  // A pass with no state comes from an older brain: not known, never ended.
  let readable = passes.filter { $0.unreadable != true && $0.state != nil }
  guard !readable.isEmpty else { return nil }
  // A pass this brain can't classify may still work: no definite answer.
  if passes.contains(where: { ($0.unreadable == true || $0.state == nil) && $0.on != false }) { return nil }
  if readable.allSatisfy({ $0.state == "ended" }) {
    let newest = readable.compactMap(\.endedAt).max()
    return .ended(at: newest.map { Date(timeIntervalSince1970: $0 / 1000) })
  }
  if !readable.contains(where: { $0.on != false && $0.state != "ended" }) { return .off }
  return nil
}

/// "today", "yesterday" or "on Nov 3", after "stopped working".
func providerCloudPassEndDay(_ date: Date) -> String {
  if Calendar.current.isDateInToday(date) { return "today" }
  if Calendar.current.isDateInYesterday(date) { return "yesterday" }
  let sameYear = Calendar.current.isDate(date, equalTo: Date(), toGranularity: .year)
  return "on " + (sameYear
    ? date.formatted(.dateTime.month(.abbreviated).day())
    : date.formatted(.dateTime.month(.abbreviated).day().year()))
}

/// "Claude ended your pass on Nov 3" (C5).
func providerCloudPassEndedLine(_ endedAt: Date?) -> String {
  endedAt.map { "Claude ended your pass \(providerCloudPassEndDay($0))" } ?? "Claude ended your pass"
}

/// The words of an ended pass, as desktop's end notice says them
/// (`adeCloudEndNotice.ts`). The phone can't make a pass: it says where to.
func providerCloudPassEndedDetail(_ endedAt: Date?) -> String {
  let stopped = endedAt.map { "stopped working \(providerCloudPassEndDay($0))" } ?? "stopped working"
  return "Claude chats and automations on your \(Brand.cloudName) computers \(stopped). \(Brand.name) can't renew a pass on its own: renew it in the \(Brand.name) desktop app, in Settings › Providers › \(Brand.cloudName) › Claude, and they work again."
}

/// Settings › Providers › ADE Cloud: the one switch for all, then the same
/// grouped list every computer gets — what works, then what needs you — and
/// each provider's page with its cards.
struct ProviderCloudPlace: View {
  let syncService: SyncService
  @ObservedObject var model: ProviderLoginsModel

  var body: some View {
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      if let status = model.status {
        ADESettingsSection(
          "\(Brand.cloudName)",
          hint: "Your cloud computers sign in with these. A sign-in on any of your computers reaches them in about a minute.",
          symbol: ADECloudMachine.symbol,
          tint: .blue
        ) {
          ADESettingsRows {
            ADESettingsRow(
              title: "Share my sign-ins with \(Brand.cloudName)",
              hint: status.cloud.enabled ? "Cloud computers use the accounts you're signed in to." : "Off: you sign in on each cloud computer yourself."
            ) {
              Toggle("", isOn: Binding(
                get: { model.pendingAll ?? status.cloud.enabled },
                set: { next in Task { await model.setAll(next) } }
              ))
              .labelsHidden()
              .tint(ADEColor.accent)
              .disabled(!model.canWrite || model.pendingAll != nil)
            }
          }
        }
        let tiles = providerCloudTiles(status)
        let ready = tiles.filter { $0.state == .signedIn }
        let rest = tiles.filter { $0.state != .signedIn }
        if !rest.isEmpty {
          ADESettingsSection(
            status.cloud.enabled ? "Needs you" : "Not shared",
            hint: status.cloud.enabled
              ? "Sign these in on any of your computers and \(Brand.cloudName) can use them."
              : "Sharing is off, so cloud chats sign in on the cloud computer instead.",
            symbol: "exclamationmark.circle",
            tint: .amber
          ) {
            ADESettingsRows {
              ForEach(rest) { tile in row(tile) }
            }
          }
        }
        if !ready.isEmpty {
          ADESettingsSection(
            ready.count == 1 ? "Ready · 1" : "Ready · \(ready.count)",
            symbol: "checkmark.circle",
            tint: .green
          ) {
            ADESettingsRows {
              ForEach(ready) { tile in row(tile) }
            }
          }
        }
        if let error = model.error {
          ADESettingsNotice(message: error, tone: .crit, dismiss: { model.error = nil })
        }
      } else if model.failed {
        ADESettingsNotice(message: "\(Brand.name) couldn't read your sign-ins on \(syncService.machineDisplayName).", actionTitle: "Retry", action: {
          Task { await model.load() }
        })
      } else {
        ADESettingsRows { ADESettingsLoadingRow(title: "Reading your sign-ins…") }
      }
    }
  }

  private func row(_ tile: ProviderCloudTile) -> some View {
    NavigationLink {
      ProviderCloudProviderPage(model: model, provider: tile.provider)
    } label: {
      ProviderCloudProviderRow(tile: tile)
    }
    .buttonStyle(ADEKitRowButtonStyle())
  }
}

/// One provider on ADE Cloud as a native settings row: logo, name, the
/// account or where the sign-in came from, and its state. Replaces the
/// two-column card grid, which cut both the email and the source line.
struct ProviderCloudProviderRow: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let tile: ProviderCloudTile

  var body: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(tile.provider), size: 30, dimmed: tile.state != .signedIn)
      VStack(alignment: .leading, spacing: 2) {
        Text(tile.label)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(streamerMode ? tile.source : tile.account.map { "\($0) · \(tile.source)" } ?? tile.source)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      ADESettingsStatus(text: tile.word, tone: tile.tone)
      ADESettingsChevron()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(tile.label), \(tile.word)\(streamerMode ? "" : tile.account.map { ", \($0)" } ?? ""). \(tile.source)")
  }
}

/// One provider on ADE Cloud: its sign-in cards, "In use on ADE Cloud" or
/// "Use on ADE Cloud", and each card's switch.
struct ProviderCloudProviderPage: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @ObservedObject var model: ProviderLoginsModel
  let provider: String
  @State private var confirming: (card: ProviderLoginsPhoneStatus.SignIn, number: Int)?

  var body: some View {
    // Once the banner shows, it carries the name: the bar shows no second,
    // plain copy of it. While the sign-ins load, the bar names the page.
    ADESettingsPage(title: workProviderSignInLabel(provider), showsBarTitle: model.status == nil) {
      if let status = model.status {
        let tile = providerCloudTile(provider, status: status)
        SettingsProviderHeroBanner(
          providerId: provider,
          title: tile.label,
          subtitle: "On \(Brand.cloudName)",
          preview: SettingsEverywhereProvider.previewProviders.contains(provider),
          status: (text: tile.word, tone: tile.tone, checking: false),
          chips: streamerMode ? [] : [tile.account].compactMap { $0 },
          dimmed: tile.state != .signedIn
        )
        // The facts first, so the page says something even where there is no
        // card and no action: what it uses, where that came from, and whether
        // sharing is on at all.
        ADESettingsSection("Status", symbol: "waveform.path.ecg", tint: .green) {
          ADESettingsRows {
            if !streamerMode, let account = tile.account {
              ADESettingsValueRow(title: "Account", value: account)
            }
            ADESettingsValueRow(title: "Sign-in", value: tile.source)
            ADESettingsValueRow(
              title: "Sharing",
              value: status.cloud.enabled ? "On" : "Off",
              tone: status.cloud.enabled ? .ok : .neutral
            )
          }
        }
        let cards = status.cards(for: provider)
        if provider == "claude" {
          claudePassSection(status)
          switch status.cloud.enabled ? providerCloudClaudePassNeed(status) : nil {
          case .ended(let at):
            ADESettingsNotice(message: "Claude ended your pass for \(Brand.cloudName). \(providerCloudPassEndedDetail(at))", tone: .crit)
          case .off:
            ADESettingsNotice(message: "Every Claude pass is off for \(Brand.cloudName). Turn one on in the \(Brand.name) desktop app, in Settings › Providers › \(Brand.cloudName) › Claude.", tone: .warn)
          case .noPass, nil:
            EmptyView()
          }
          ADESettingsNotice(message: "\(Brand.cloudName) never uses Claude's own login. A Claude pass (one approve, good for a year, cloud only) is made in the \(Brand.name) desktop app.", tone: .neutral)
        } else if cards.isEmpty {
          ADESettingsNotice(message: status.provider(provider)?.carry == "fallback"
            ? "\(tile.label) can't be carried to \(Brand.cloudName). Sign in on the cloud computer, or use a key."
            : "No \(tile.label) sign-in in your \(Brand.name) account yet. Sign in on any of your computers and it reaches \(Brand.cloudName).", tone: .neutral)
        } else {
          ADESettingsSection("Sign-ins in your \(Brand.name) account") {
            VStack(spacing: 10) {
              ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                ProviderSignInCardView(
                  signIn: card,
                  number: index + 1,
                  badge: card.inUseOnCloud ? .inUse("In use on \(Brand.cloudName)") : card.onForCloud ? .action("Use on \(Brand.cloudName)") : .off,
                  lines: [],
                  busy: model.busy.contains(card.key),
                  canWrite: model.canWrite,
                  onAction: { confirming = (card, index + 1) },
                  toggle: (label: "On for \(Brand.cloudName)", isOn: card.onForCloud, set: { next in Task { await model.setCloud(card, on: next) } })
                )
              }
            }
          }
        }
        if let error = model.error {
          ADESettingsNotice(message: error, tone: .crit, dismiss: { model.error = nil })
        }
      } else if model.failed || !model.supported {
        // Opened from a chat, the read can fail where Settings would not show this page.
        ADESettingsNotice(message: "\(Brand.name) couldn't read your sign-ins. Connect to one of your computers, then try again.", actionTitle: "Retry", action: {
          Task { await model.load() }
        })
      } else {
        ADESettingsRows { ADESettingsLoadingRow(title: "Reading your sign-ins…") }
      }
    }
    .tint(SettingsProviderBrand.of(provider).accent)
    .alert(
      confirming.map { "Use \(streamerMode ? "Sign-in \($0.number)" : $0.card.name) on \(Brand.cloudName)?" } ?? "",
      isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
      presenting: confirming
    ) { choice in
      Button("Use it") { Task { await model.use(choice.card) } }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("A turn that runs now finishes on the sign-in it started with. The next message on \(Brand.cloudName) uses this one.")
    }
  }

  @ViewBuilder
  private func claudePassSection(_ status: ProviderLoginsPhoneStatus) -> some View {
    ProviderClaudePassesSection(status: status)
  }
}

// MARK: - Claude passes

/// The account's Claude passes, by name and state. A pass is made on the
/// desktop, so these are facts to read, not controls: without them a page
/// said only what it could not do.
///
/// Its own view, so the cloud place and Claude's own provider page both show
/// the passes. A person who opens Claude should not look in a second place for
/// the pass that runs Claude on a cloud computer.
struct ProviderClaudePassesSection: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let status: ProviderLoginsPhoneStatus

  var body: some View {
    let passes = status.claudePasses ?? []
    if !passes.isEmpty {
      ADESettingsSection(
        passes.count == 1 ? "Claude pass" : "Claude passes · \(passes.count)",
        hint: "One approve on the desktop, good for a year, for \(Brand.cloudName) only.",
        symbol: "ticket",
        tint: .violet
      ) {
        ADESettingsRows {
          ForEach(passes, id: \.key) { pass in
            ADESettingsRow(
              title: streamerMode ? "Claude pass" : pass.email ?? pass.label ?? "Claude pass",
              hint: Self.passLine(pass),
              symbol: "ticket"
            ) {
              ADESettingsStatus(text: Self.passWord(pass), tone: Self.passTone(pass))
            }
          }
        }
      }
    }
  }

  /// What a pass's second line says: where new chats go, and when it runs out.
  static func passLine(_ pass: ProviderLoginsPhoneStatus.Pass) -> String? {
    var parts: [String] = []
    if pass.newChats == true { parts.append("New chats use it") }
    if pass.on == false { parts.append("Off for \(Brand.cloudName)") }
    if let days = pass.endsInDays, days <= 30 {
      parts.append(days <= 0 ? "Out of days" : "Ends in \(max(0, Int(days))) days")
    }
    if pass.unreadable == true { parts.append("\(Brand.name) can't read this one") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  static func passWord(_ pass: ProviderLoginsPhoneStatus.Pass) -> String {
    if pass.unreadable == true { return "Unknown" }
    switch pass.state {
    case "ended": return "Ended"
    case "ending_soon": return "Ending soon"
    case "estimate_passed": return "Past estimate"
    case "active": return pass.on == false ? "Off" : "Active"
    default: return pass.on == false ? "Off" : "Saved"
    }
  }

  static func passTone(_ pass: ProviderLoginsPhoneStatus.Pass) -> ADEKitTone {
    if pass.unreadable == true || pass.on == false { return .neutral }
    switch pass.state {
    case "ended": return .crit
    case "ending_soon", "estimate_passed": return .warn
    default: return .ok
    }
  }
}

// MARK: - A computer's cards

/// A computer's provider page part: the provider's sign-ins in the ADE
/// account as cards, "In use here" on the one the machine the phone drives
/// uses. A computer can't take a sign-in from the account yet, so the other
/// cards say how to use them there, with no button that would fail.
struct ProviderMachineSignIns: View {
  @ObservedObject var model: ProviderLoginsModel
  let provider: String
  let machineName: String
  let cloudOn: Bool

  var body: some View {
    if let status = model.status, let row = status.provider(provider), row.carry == "carried" {
      let cards = status.cards(for: provider)
      ADESettingsSection("Sign-ins in your \(Brand.name) account") {
        if cards.isEmpty {
          ADESettingsRows {
            ADESettingsRow("No \(workProviderSignInLabel(provider)) sign-in in your \(Brand.name) account yet.")
          }
        } else {
          VStack(spacing: 10) {
            ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
              let inUseHere = status.thisComputer.cloudComputer
                ? card.inUseOnCloud
                : row.local.key == card.key
              ProviderSignInCardView(
                signIn: card,
                number: index + 1,
                badge: inUseHere ? .inUse("In use here") : .none,
                lines: (inUseHere ? [] : ["To use it here, sign in on \(machineName)."])
                  + (cloudOn && card.inUseOnCloud ? ["In use on \(Brand.cloudName)"] : []),
                busy: false,
                canWrite: false,
                onAction: {},
                toggle: nil
              )
            }
          }
        }
      }
    }
  }
}

/// One sign-in in the ADE account (`SignInAccountCard`): its name, where it
/// came from, who renewed it, the place's mark or button, and its switch.
struct ProviderSignInCardView: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  enum Badge: Equatable {
    case none
    case inUse(String)
    case action(String)
    case off
  }

  let signIn: ProviderLoginsPhoneStatus.SignIn
  let number: Int
  let badge: Badge
  let lines: [String]
  let busy: Bool
  let canWrite: Bool
  let onAction: () -> Void
  let toggle: (label: String, isOn: Bool, set: (Bool) -> Void)?

  private var title: String {
    streamerMode ? "Sign-in \(number)" : signIn.title
  }

  private var marked: Bool {
    if case .inUse = badge { return true }
    return false
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(title)
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(signIn.onForCloud ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 6)
        switch badge {
        case .none:
          EmptyView()
        case .inUse(let text):
          ADEKitTag(text: text, tone: .accent, keepsCase: true)
        case .off:
          ADEKitTag(text: "Off for \(Brand.cloudName)", keepsCase: true)
        case .action(let text):
          Button(text, action: onAction)
            .buttonStyle(ADEKitButtonStyle())
            .disabled(busy || !canWrite)
        }
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(providerSignInSourceLine(signIn))
        if let renewed = providerSignInRenewedLine(signIn) { Text(renewed) }
        if let renewsNow = providerSignInRenewsNowLine(signIn) { Text(renewsNow) }
        ForEach(lines, id: \.self) { line in
          Text(line).foregroundStyle(ADEColor.textSecondary)
        }
      }
      .font(.system(size: 12.5))
      .foregroundStyle(ADEColor.textMuted)
      if let toggle {
        HStack {
          Text(toggle.label)
            .font(.system(size: 13))
            .foregroundStyle(toggle.isOn ? ADEColor.textSecondary : ADEColor.textMuted)
          Spacer()
          if busy {
            ProgressView().controlSize(.small)
          } else {
            Toggle("", isOn: Binding(get: { toggle.isOn }, set: toggle.set))
              .labelsHidden()
              .tint(ADEColor.accent)
              .disabled(!canWrite)
          }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(toggle.label): \(title)")
      }
    }
    .padding(ADEKit.inset)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(marked ? ADEColor.accent.opacity(0.06) : ADEKit.surface, in: shape)
    .overlay(shape.strokeBorder(marked ? ADEColor.accent.opacity(0.4) : ADEKit.edge, lineWidth: marked ? 1 : 0.75))
  }
}

// MARK: - The model

/// The account's sign-ins as one page reads them, on the machine the phone
/// drives: read on open, after each write (the write's answer is the new
/// status), when the machine pushes `provider_logins_changed` and when the
/// connection comes back (a push sent while it was down is not replayed). No
/// timer and no poll. The newest read or write's answer wins.
@MainActor
final class ProviderLoginsModel: ObservableObject {
  @Published private(set) var status: ProviderLoginsPhoneStatus?
  @Published private(set) var failed = false
  @Published private(set) var busy: Set<String> = []
  @Published private(set) var pendingAll: Bool?
  @Published var error: String?

  private let host: ProviderAccountsHost?
  private let answersStatus: () -> Bool
  private let writable: () -> Bool
  /// Whose status it is (account and computer), for `ScreenMemory`. Nil where
  /// the model starts from an answer it was given.
  private var memoryScope: () -> String? = { nil }
  private var changeWatch: AnyCancellable?
  /// Bumped by each read and write: only the newest one's answer lands.
  private var request = 0

  init(host: SyncService) {
    self.host = host
    answersStatus = { [weak host] in host?.supportsRemoteAction("providerLogins.status") ?? false }
    writable = { [weak host] in host?.canInvokeRemoteAction("providerLogins.use") ?? false }
    memoryScope = { [weak host] in
      host.map { "\(AccountService.shared.identity?.userId ?? "-")|\($0.focusedMachineKey ?? "none")" }
    }
    if let scope = memoryScope() {
      status = ScreenMemory.shared.value("provider-logins", scope: scope)
    }
    watchChanges(host)
  }

  private func remember(_ scope: String?) {
    guard let scope, scope == memoryScope(), let status else { return }
    ScreenMemory.shared.store(status, "provider-logins", scope: scope)
  }

  /// Reads and writes on `readHost` (a chat's own cloud computer that
  /// already answered `status`), starting from that answer. `changes` says
  /// when the account's sign-ins changed on any connected machine.
  init(readHost: ProviderAccountsHost, status: ProviderLoginsPhoneStatus?, changes: SyncService?) {
    self.host = readHost
    self.status = status
    answersStatus = { [weak readHost] in readHost?.supportsProviderAccountsAction("providerLogins.status") ?? false }
    writable = { [weak readHost] in readHost?.canChangeProviderAccounts ?? false }
    if let changes { watchChanges(changes) }
  }

  #if DEBUG
  init(fixture: ProviderLoginsPhoneStatus) {
    self.host = nil
    self.status = fixture
    answersStatus = { true }
    writable = { true }
  }
  #endif

  private func watchChanges(_ service: SyncService) {
    changeWatch = service.$providerLoginsRevision
      .dropFirst()
      .removeDuplicates()
      .sink { [weak self] _ in
        Task { @MainActor in await self?.load() }
      }
  }

  /// The connected machine answers `providerLogins.*` (a newer brain).
  var supported: Bool { host == nil || answersStatus() }

  /// The phone may change sign-ins there (a controlling device).
  var canWrite: Bool { host == nil || writable() }

  func load() async {
    guard let host, supported else { return }
    request += 1
    let mine = request
    let scope = memoryScope()
    do {
      let read = try await ProviderLoginsPhoneStatus.read(on: host)
      guard mine == request else { return }
      if status != read { status = read }
      if failed { failed = false }
      remember(scope)
    } catch {
      guard mine == request else { return }
      failed = status == nil
    }
  }

  func setAll(_ on: Bool) async {
    pendingAll = on
    defer { pendingAll = nil }
    await write("setCloudAll", args: ["on": on], busyKey: nil)
  }

  func setCloud(_ signIn: ProviderLoginsPhoneStatus.SignIn, on: Bool) async {
    await write("setCloud", args: ["key": signIn.key, "on": on], busyKey: signIn.key)
  }

  func use(_ signIn: ProviderLoginsPhoneStatus.SignIn) async {
    await write("use", args: ["provider": signIn.provider, "key": signIn.key, "slot": signIn.slot], busyKey: signIn.key)
    if error == nil { ADEHaptics.success() }
  }

  private func write(_ method: String, args: [String: Any], busyKey: String?) async {
    guard let host else { return }
    if let busyKey { busy.insert(busyKey) }
    defer { if let busyKey { busy.remove(busyKey) } }
    error = nil
    request += 1
    let mine = request
    let scope = memoryScope()
    do {
      let written = try await ProviderLoginsPhoneStatus.write(method, args: args, on: host)
      if mine == request {
        status = written
        remember(scope)
      }
    } catch {
      self.error = "\(Brand.name) couldn't change that. \(SyncUserFacingError.message(for: error))"
      ADEHaptics.error()
    }
  }
}
