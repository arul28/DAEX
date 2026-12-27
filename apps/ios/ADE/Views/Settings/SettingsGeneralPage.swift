import OSLog
import SwiftUI

private let settingsGeneralLog = Logger(subsystem: "com.ade.ios", category: "SettingsGeneral")

// Settings › General, where Settings opens. The desktop's General page
// (`GeneralPage.tsx`) on the phone, in the same order: what needs attention,
// then "You" and "Machines" (the desktop's "This machine": on the
// phone that name reads as the phone; side by side where the window is wide
// enough), then ADE itself with every machine's version. Each block is one
// panel of rows, as on every other Settings page: a lead row that says who or
// what, then one row per fact, each opening the page that owns it.

/// The page. `ConnectionSettingsView` owns the connection state and the pages
/// the rows open, and hands them in.
struct SettingsGeneralPage: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let syncService: SyncService
  let machines: [SettingsMachine]
  let onSignIn: () -> Void
  let accountPage: () -> AnyView
  let usagePage: () -> AnyView
  let providersPage: () -> AnyView
  let machinesPage: () -> AnyView
  let advancedPage: () -> AnyView
  /// Integrations, where a GitHub sign-in that ended is fixed. Nil leaves the
  /// GitHub attention row a statement.
  var integrationsPage: (() -> AnyView)? = nil
  /// The connection's status and its one action (Disconnect, Reconnect, Wake),
  /// drawn as a row under the machine. Given whether the row above names the
  /// machine, so the status line names it only when that row cannot.
  let connection: (_ machineShownAbove: Bool) -> AnyView

  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var machineUpdates = MachineUpdateStore.shared
  /// Read only: the account's GitHub state as the phone already knows it.
  /// General asks GitHub nothing of its own.
  @ObservedObject private var github = GitHubAccountConnection.shared
  @EnvironmentObject private var appUpdateAdvisor: AppUpdateAdvisor
  @Environment(\.openURL) private var openURL
  /// What this page last read from one computer, kept in `ScreenMemory` so
  /// its rows open with their values.
  private struct Known {
    var scope: String
    var aiStatus: SettingsAiStatus?
    var weekTotals: [Int]?
  }

  /// Read since the page opened. `shown` is what the rows draw.
  @State private var read: Known?
  /// Whether each question was answered, with or without a value, since it was
  /// last asked. Until then a row without a value says it is loading.
  @State private var aiAnswered = false
  @State private var weekAnswered = false
  /// The computer and project the two answers above are for.
  @State private var answeredScope: String?
  /// The page an attention row opened. Set only for the rows that lead to a
  /// page; an app update opens the store instead.
  @State private var attentionTarget: SettingsAttentionTarget?

  /// For drawing: a link that only dials again after a return to the app
  /// keeps the page as it was.
  private var showsConnected: Bool { syncService.presentedLink.showsLive }

  /// The computer in front's values, never another's.
  private var shown: Known {
    let scope = syncService.settingsScope
    if let read, read.scope == scope { return read }
    return ScreenMemory.shared.value("settings-general", scope: scope) ?? Known(scope: scope)
  }

  private var primary: SettingsMachine? { machines.first(where: \.isPrimary) }

  var body: some View {
    ADESettingsPage(route: .general) {
      if !attentionItems.isEmpty {
        SettingsAttentionStrip(items: attentionItems, onOpen: open)
      }
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .top, spacing: 18) {
          youSection.frame(minWidth: 300)
          machineSection.frame(minWidth: 300)
        }
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          youSection
          machineSection
        }
      }
      SettingsAdeHeroCard(
        machines: machines,
        compatibility: syncService.hostCompatibilityMode,
        advancedPage: advancedPage
      )
    }
    .task { await machineUpdates.refreshLatestBuilds() }
    .machineUpdateConfirmation(origin: SettingsAdeHeroCard.updateOrigin)
    .navigationDestination(item: $attentionTarget) { target in
      switch target {
      case .providers: providersPage()
      case .machines: machinesPage()
      case .integrations(let anchor):
        if let anchor {
          SettingsIntegrationsPage(syncService: syncService, initialAnchor: anchor)
        } else {
          integrationsPage?() ?? AnyView(EmptyView())
        }
      // Never set: an app update opens the store, it pushes nothing.
      case .appUpdate: EmptyView()
      }
    }
    .task(id: "\(syncService.connectionState.rawValue):\(primary?.id ?? "-")") {
      await load()
    }
  }

  /// What an attention row leads to: the page that fixes it, or the store.
  private func open(_ target: SettingsAttentionTarget) {
    switch target {
    case .appUpdate(let url): openURL(url)
    case .providers, .machines, .integrations: attentionTarget = target
    }
  }

  // MARK: You

  private var youSection: some View {
    ADESettingsSection("You", symbol: "person.crop.circle", tint: .accent) {
      ADESettingsRows {
        accountRow
        ADESettingsPageLink(title: SettingsRoute.providers.title, destination: providersPage) { _, pushes in
          ADESettingsRow(title: "Providers", symbol: SettingsRoute.providers.symbol, tint: .violet) {
            SettingsGeneralTrailing(pushes: pushes) {
              providerValue
            }
          }
        }
        ADESettingsPageLink(title: SettingsRoute.usage.title, destination: usagePage) { _, pushes in
          ADESettingsRow(title: "This week", symbol: SettingsRoute.usage.symbol, tint: .teal) {
            SettingsGeneralTrailing(pushes: pushes) {
              weekValue
            }
          }
        }
      }
    }
  }

  /// Who is signed in, opening Account; or, signed out, one row that says so
  /// with the one button that fixes it.
  @ViewBuilder
  private var accountRow: some View {
    switch account.phase {
    case .signedIn:
      if let identity = account.identity {
        ADESettingsPageLink(title: SettingsRoute.account.title, destination: accountPage) { _, pushes in
          SettingsGeneralLeadRow(title: streamerMode ? "Your account" : identity.displayName, subtitle: streamerMode ? nil : identity.email) {
            AccountAvatar(identity: identity)
          } trailing: {
            if pushes { ADESettingsChevron() }
          }
        }
      }
    case .loading:
      ADESettingsLoadingRow(title: "Checking your account…")
    default:
      SettingsGeneralLeadRow(
        title: "Not signed in",
        subtitle: account.isConfigured
          ? "Reach your machines from any network."
          : "Pair a computer with a code instead."
      ) {
        SettingsGeneralPlaceholderAvatar()
      } trailing: {
        if account.isConfigured {
          Button("Sign in", action: onSignIn)
            .buttonStyle(ADEKitButtonStyle(prominent: true))
            .accessibilityLabel("Sign in to \(Brand.name)")
        }
      }
    }
  }

  @ViewBuilder
  private var providerValue: some View {
    if let summary = providerSummary {
      ADESettingsStatus(text: summary.text, tone: summary.tone)
    } else {
      ProgressView().controlSize(.small)
    }
  }

  @ViewBuilder
  private var weekValue: some View {
    if let weekTotals = shown.weekTotals {
      let total = adeUsageCompact(weekTotals.reduce(0, +))
      HStack(spacing: 10) {
        if weekTotals.count >= 2 {
          SettingsSparkline(values: weekTotals.map(Double.init), height: 20)
            .frame(width: 56)
            .accessibilityHidden(true)
        }
        Text(total)
          .font(.adeMono(13))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("\(total) tokens")
    } else if showsConnected && !weekAnswered {
      ADESkeletonView(width: 76, height: 14)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading usage…")
    } else {
      Text("Unavailable")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityLabel("Usage unavailable")
    }
  }

  // MARK: Machines

  /// The machines the phone works on. Two or more read as one set: the
  /// section names them all and Machines owns each one's actions, so the
  /// machine the phone happens to be focused on is never singled out.
  private var connectedMachines: [SettingsMachine] { machines.filter(\.isConnectedSet) }

  private var machineSection: some View {
    let several = connectedMachines.count > 1
    return ADESettingsSection("Machines", symbol: "desktopcomputer", tint: .pink) {
      ADESettingsRows {
        ADESettingsPageLink(title: SettingsRoute.machines.title, destination: machinesPage) { _, pushes in
          SettingsGeneralLeadRow(
            title: several ? "\(connectedMachines.count) computers" : (primary?.name ?? "No computer yet"),
            subtitle: several ? connectedMachines.map(\.title).joined(separator: ", ") : machineSubtitle
          ) {
            ADESettingsIconTile(
              symbol: several ? "desktopcomputer" : (primary?.symbol ?? "desktopcomputer"),
              tint: primary == nil ? .slate : .accent,
              size: 44
            )
          } trailing: {
            if pushes { ADESettingsChevron() }
          }
        }
        if !several {
          connection(primary != nil)
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 12)
        }
      }
    }
  }

  private var machineSubtitle: String {
    guard let primary else { return "The computer this phone works on." }
    return [primary.appVersion.map(adeVersionDisplayLabel), primary.detail]
      .compactMap { $0 }
      .joined(separator: " · ")
  }

  // MARK: Providers

  private var providerCounts: (detected: Int, signedIn: Int)? { shown.aiStatus?.signInCounts }

  /// The machine's providers in a few words; nil while the first check runs.
  private var providerSummary: (text: String, tone: ADEKitTone)? {
    guard showsConnected else { return ("Not connected", .neutral) }
    guard let counts = providerCounts else { return aiAnswered ? ("Unknown", .neutral) : nil }
    if counts.detected == 0 { return ("None found", .neutral) }
    let needSignIn = counts.detected - counts.signedIn
    if needSignIn > 0 { return ("\(needSignIn) need\(needSignIn == 1 ? "s" : "") sign-in", .warn) }
    return ("\(counts.signedIn) ready", .ok)
  }

  // MARK: Needs attention

  /// Every machine but the focused one that the phone is live on right now.
  /// The phone keeps several, so "not connected" to one is not "cut off".
  private var liveOtherMachines: [SettingsMachine] {
    machines.filter { $0.isLive && !$0.isPrimary }
  }

  private var attentionItems: [SettingsAttentionItem] {
    var items: [SettingsAttentionItem] = []
    if let version = appUpdateAdvisor.availableVersion {
      items.append(.init(
        text: "\(Brand.name) \(version) is out for this \(UIDevice.current.model)",
        tone: .warn,
        target: appUpdateAdvisor.storeURL.map(SettingsAttentionTarget.appUpdate)
      ))
    }
    if !showsConnected, let primary {
      // The phone can be off this computer and still working, on another of
      // the account's. Saying only "Not connected" there reads as cut off.
      let live = liveOtherMachines
      let others: String? = {
        guard !live.isEmpty else { return nil }
        if live.count == 1 { return "\(live[0].title) is still live" }
        return "\(live.count) other computers are still live"
      }()
      items.append(.init(
        text: others.map { "Not connected to \(primary.name) · \($0)" } ?? "Not connected to \(primary.name)",
        tone: others == nil ? .crit : .warn,
        target: .machines
      ))
    }
    if showsConnected, syncService.hostCompatibilityMode == .limited, let name = primary?.name {
      items.append(.init(text: "\(name) runs an older \(Brand.name)", tone: .warn, target: .machines))
    }
    if case .needsReauth = github.state {
      items.append(.init(
        text: "GitHub connection ended",
        tone: .warn,
        target: integrationsPage == nil ? nil : .integrations(anchor: "github")
      ))
    }
    if showsConnected, let counts = providerCounts, counts.detected > counts.signedIn {
      let count = counts.detected - counts.signedIn
      items.append(.init(
        text: "\(count) \(count == 1 ? "provider needs" : "providers need") sign-in",
        tone: .warn,
        target: .providers
      ))
    }
    for machine in machines where !machineUpdates.isBusy(machine) {
      guard let target = machineUpdates.target(for: machine) else { continue }
      items.append(.init(
        id: "machine-update:\(machine.id)",
        text: "\(machine.title) can update to \(target.targetVersion)",
        tone: .warn,
        target: .machines
      ))
    }
    for machine in machines where !machine.isPrimary && machine.isConnectedSet && machine.subtitleIsProblem {
      // Two machines can share a name, so the machine's id keeps each row its own.
      items.append(.init(
        id: "machine:\(machine.id)",
        text: "\(machine.title): \(machine.subtitle)",
        tone: .warn,
        target: .machines
      ))
    }
    return items
  }

  // MARK: Data

  /// This week's tokens and the machine's providers, both from the machine the
  /// phone works on. Each is optional: an older machine answers neither.
  /// A failed read keeps the value of an earlier one.
  private func load() async {
    let scope = syncService.settingsScope
    // A link that only dials again after a return to the app keeps its
    // answers: a row that said "Unavailable" must not go back to loading.
    if !showsConnected || answeredScope != scope {
      aiAnswered = false
      weekAnswered = false
      answeredScope = scope
    }
    guard syncService.connectionState == .connected else { return }
    // Side by side: the tokens answer at once, the provider check can take 30 s.
    async let week: Void = loadWeek(scope)
    async let providers: Void = loadProviders(scope)
    _ = await (week, providers)
  }

  private func loadWeek(_ scope: String) async {
    if syncService.supportsRemoteAction("usage.getAdeStats") {
      do {
        let week = try await syncService.fetchAdeUsageStats(preset: "7d")
        keep(scope) { $0.weekTotals = week.daily.map { $0.totalTokens ?? 0 } }
      } catch {
        guard !Task.isCancelled else { return }
        settingsGeneralLog.warning("This week's usage read failed: \(error.localizedDescription, privacy: .public)")
      }
    }
    if !Task.isCancelled { weekAnswered = true }
  }

  private func loadProviders(_ scope: String) async {
    if syncService.supportsRemoteAction("ai.getStatus") {
      do {
        let status = try await syncService.fetchAiSettingsStatus()
        keep(scope) { $0.aiStatus = status }
      } catch {
        guard !Task.isCancelled else { return }
        settingsGeneralLog.warning("Provider status read failed: \(error.localizedDescription, privacy: .public)")
      }
    }
    if !Task.isCancelled { aiAnswered = true }
  }

  private func keep(_ scope: String, _ change: (inout Known) -> Void) {
    guard !Task.isCancelled, syncService.settingsScope == scope else { return }
    var next = shown
    change(&next)
    read = next
    ScreenMemory.shared.store(next, "settings-general", scope: scope)
  }
}

// MARK: - Row pieces

/// The lead row of a General panel: a 44pt picture, a name, one quiet line,
/// then a chevron or the one button the row needs.
struct SettingsGeneralLeadRow<Leading: View, Trailing: View>: View {
  let title: String
  var subtitle: String?
  @ViewBuilder var leading: () -> Leading
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    HStack(spacing: 14) {
      leading()
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
            .truncationMode(.middle)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      // The button keeps its full label; the text wraps instead.
      trailing()
        .fixedSize()
        .layoutPriority(2)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

/// A row's value, then the chevron when the row pushes its page.
struct SettingsGeneralTrailing<Value: View>: View {
  let pushes: Bool
  @ViewBuilder var value: () -> Value

  var body: some View {
    HStack(spacing: 8) {
      value()
      if pushes { ADESettingsChevron() }
    }
  }
}

/// The signed-out picture: an empty person in a soft circle, the same size
/// and shape as the avatar that replaces it.
struct SettingsGeneralPlaceholderAvatar: View {
  var body: some View {
    Image(systemName: "person.fill")
      .font(.system(size: 19, weight: .medium))
      .foregroundStyle(ADEColor.textMuted)
      .frame(width: 44, height: 44)
      .background(ADEKit.track, in: Circle())
      .overlay(Circle().strokeBorder(ADEKit.rule, lineWidth: 1))
      .accessibilityHidden(true)
  }
}

/// A small line chart with a soft fill under it and a dot on the last value.
struct SettingsSparkline: View {
  let values: [Double]
  var height: CGFloat = 26

  var body: some View {
    GeometryReader { proxy in
      let points = Self.points(values, in: proxy.size)
      ZStack {
        Path { path in
          guard let first = points.first, let last = points.last else { return }
          path.move(to: CGPoint(x: first.x, y: proxy.size.height))
          points.forEach { path.addLine(to: $0) }
          path.addLine(to: CGPoint(x: last.x, y: proxy.size.height))
          path.closeSubpath()
        }
        .fill(LinearGradient(colors: [ADEColor.textPrimary.opacity(0.13), .clear], startPoint: .top, endPoint: .bottom))
        Path { path in
          guard let first = points.first else { return }
          path.move(to: first)
          points.dropFirst().forEach { path.addLine(to: $0) }
        }
        .stroke(ADEColor.textSecondary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
        if let last = points.last {
          Circle()
            .fill(ADEColor.textPrimary)
            .frame(width: 5, height: 5)
            .position(last)
        }
      }
    }
    .frame(height: height)
  }

  private static func points(_ values: [Double], in size: CGSize) -> [CGPoint] {
    guard values.count >= 2, let high = values.max() else { return [] }
    let low = min(values.min() ?? 0, high)
    let span = max(high - low, 1)
    let step = size.width / CGFloat(values.count - 1)
    // A 3pt margin top and bottom keeps the line and its dot inside the frame.
    let usable = max(size.height - 6, 1)
    return values.enumerated().map { index, value in
      CGPoint(x: CGFloat(index) * step, y: 3 + usable * (1 - CGFloat((value - low) / span)))
    }
  }
}

// MARK: - Needs attention

/// Where an attention row leads: the page that fixes what it says, or this
/// phone's own listing in the App Store.
enum SettingsAttentionTarget: Hashable, Identifiable {
  case providers
  case machines
  case integrations(anchor: String? = nil)
  case appUpdate(URL)

  var id: String {
    switch self {
    case .providers: return "providers"
    case .machines: return "machines"
    case .integrations(let anchor): return anchor.map { "integrations:\($0)" } ?? "integrations"
    case .appUpdate(let url): return "app-update:\(url.absoluteString)"
    }
  }
}

struct SettingsAttentionItem: Identifiable, Equatable {
  let id: String
  let text: String
  let tone: ADEKitTone
  /// What tapping the row opens. Nil leaves the row a statement.
  let target: SettingsAttentionTarget?

  /// `id` defaults to the text, which is unique for every reason but a machine's.
  init(id: String? = nil, text: String, tone: ADEKitTone, target: SettingsAttentionTarget? = nil) {
    self.id = id ?? text
    self.text = text
    self.tone = tone
    self.target = target
  }
}

/// The desktop's "N things need attention" strip: one line with the reasons,
/// opening to the full list. Each reason that has somewhere to go is a row
/// that goes there, so the strip is the fix and not only the news.
struct SettingsAttentionStrip: View {
  let items: [SettingsAttentionItem]
  /// Opens what a row is about. Nil leaves every row a statement.
  var onOpen: ((SettingsAttentionTarget) -> Void)?
  @State private var expanded = false

  private var tone: ADEKitTone { items.contains { $0.tone == .crit } ? .crit : .warn }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        withAnimation(.snappy(duration: 0.2)) { expanded.toggle() }
      } label: {
        HStack(spacing: 10) {
          ADEKitDot(tone: tone, size: 7)
          VStack(alignment: .leading, spacing: 2) {
            Text(items.count == 1 ? "1 thing needs attention" : "\(items.count) things need attention")
              .font(.system(size: 14, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
            if !expanded {
              Text(items.prefix(2).map(\.text).joined(separator: " · "))
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
            }
          }
          Spacer(minLength: 8)
          Image(systemName: "chevron.down")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(expanded ? 180 : 0))
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(expanded ? "Hides the list." : "Shows the list.")
      if expanded {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(items) { item in
            if let target = item.target, let onOpen {
              Button { onOpen(target) } label: { reason(item, opens: true) }
                .buttonStyle(.plain)
                .accessibilityHint("Opens what fixes this.")
            } else {
              reason(item, opens: false)
            }
          }
        }
        .padding(.horizontal, ADEKit.inset - 6)
        .padding(.bottom, 10)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(tone.color.opacity(0.07), in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous).strokeBorder(tone.color.opacity(0.35), lineWidth: 0.75))
  }

  /// One reason. A reason that opens something carries the chevron that says
  /// so and a full-width tap target.
  private func reason(_ item: SettingsAttentionItem, opens: Bool) -> some View {
    HStack(spacing: 8) {
      // The dot sits on the first line's baseline; the chevron centres on the
      // whole row, as iOS centres a row's accessory over wrapped text.
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        ADEKitDot(tone: item.tone, size: 6)
        Text(item.text)
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 6)
      if opens {
        ADESettingsChevron()
      }
    }
    .padding(.horizontal, 6)
    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}

// MARK: - ADE

/// "ADE": the build on this phone over the desktop's hero wash, with its one
/// action, pending machine updates, version details and Advanced.
struct SettingsAdeHeroCard: View {
  let machines: [SettingsMachine]
  let compatibility: SyncHostCompatibilityMode
  let advancedPage: () -> AnyView
  @EnvironmentObject private var appUpdateAdvisor: AppUpdateAdvisor
  @ObservedObject private var machineUpdates = MachineUpdateStore.shared
  @Environment(\.openURL) private var openURL
  @State private var whatsNewPresented = false

  private var state: String {
    if appUpdateAdvisor.isChecking { return "Checking for updates…" }
    if let version = appUpdateAdvisor.availableVersion { return "\(Brand.name) \(version) is ready to install" }
    return appUpdateAdvisor.hasChecked ? "Up to date" : "Not checked yet"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      hero
      if !machines.isEmpty {
        machineVersions
        Rectangle().fill(ADEKit.rule).frame(height: 0.75)
      }
      if compatibility == .limited, let name = machines.first(where: \.isPrimary)?.title {
        // A row of this card, not a notice card inside it: a second rounded
        // plane inside the first reads as a box that slipped in.
        SettingsInlineNotice(message: "\(name) runs an older \(Brand.name), so some things here stay read-only. Update \(Brand.name) on it to use everything.")
        Rectangle().fill(ADEKit.rule).frame(height: 0.75)
      }
      Button { whatsNewPresented = true } label: {
        HStack(spacing: 10) {
          Image(systemName: "sparkles")
            .font(.system(size: 14))
            .foregroundStyle(ADEColor.textSecondary)
          Text("What's new").font(.system(size: 14)).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          ADESettingsChevron()
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(minHeight: 48)
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .fullScreenCover(isPresented: $whatsNewPresented) { WhatsNewSheet(pages: WhatsNewPage.available) }
      .task { await WhatsNewOffers.read() }
      Rectangle().fill(ADEKit.rule).frame(height: 0.75)
      NavigationLink {
        advancedPage()
      } label: {
        HStack(spacing: 10) {
          Image(systemName: SettingsRoute.advanced.symbol)
            .font(.system(size: 14))
            .foregroundStyle(ADEColor.textSecondary)
          // Two Texts, not one joined with `+`: that operator is deprecated
          // on iOS 26, and the title then keeps its width while only the
          // quiet half shortens on a narrow phone.
          Text("Advanced")
            .font(.system(size: 14))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .fixedSize()
          Text("connection, delivery, this build")
            .font(.system(size: 14))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.tail)
          Spacer(minLength: 8)
          ADESettingsChevron()
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(minHeight: 48)
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
    .adeKitCard(padding: nil)
  }

  @ViewBuilder
  private var machineVersions: some View {
    // Keep in-flight, remote and manual updates visible. An offline machine's
    // version may be unknown, so don't claim that every other one is current.
    let groups = Dictionary(grouping: machines) { machine in
      machineUpdates.isBusy(machine) || machineUpdates.target(for: machine) != nil || status(machine)?.tone == .warn
    }
    if let updates = groups[true] {
      HStack(spacing: 8) {
        ADEEyebrow("Machine updates")
        Spacer(minLength: 8)
        SettingsMachineUpdateAllButton(machines: updates, origin: Self.updateOrigin)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.top, 14)
      .padding(.bottom, 6)
      versionRows(updates)
        .padding(.horizontal, ADEKit.inset)
    }
    if let others = groups[false] {
      if groups[true] != nil { ADESettingsHairline() }
      DisclosureGroup {
        versionRows(others)
      } label: {
        Text(groups[true] == nil ? "Machine versions (\(others.count))" : "Other machines (\(others.count))")
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minHeight: 46)
      }
      .tint(ADEColor.textMuted)
      .padding(.horizontal, ADEKit.inset)
    }
  }

  private func versionRows(_ rows: [SettingsMachine]) -> some View {
    VStack(spacing: 0) {
      ForEach(Array(rows.enumerated()), id: \.element.id) { index, machine in
        if index > 0 { ADESettingsHairline() }
        machineRow(machine)
      }
    }
  }

  private var hero: some View {
    HStack(alignment: .center, spacing: 16) {
      Image("BrandMark")
        .resizable()
        .scaledToFit()
        .frame(height: 30)
        .accessibilityLabel(Brand.name)
      VStack(alignment: .leading, spacing: 4) {
        Text(Self.appVersion)
          .font(.system(size: 22, weight: .medium, design: .monospaced))
          .foregroundStyle(.white)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        Text(state)
          .font(.system(size: 13))
          .foregroundStyle(.white.opacity(0.82))
          .lineLimit(2)
      }
      Spacer(minLength: 8)
      heroButton
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 22)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background { SettingsAdeHeroWash() }
    .environment(\.colorScheme, .dark)
  }

  @ViewBuilder
  private var heroButton: some View {
    if appUpdateAdvisor.availableVersion != nil, let url = appUpdateAdvisor.storeURL {
      Button("Update") { openURL(url) }
        .buttonStyle(SettingsHeroButtonStyle(prominent: true))
    } else {
      Button {
        Task { await appUpdateAdvisor.checkForUpdates(force: true) }
      } label: {
        if appUpdateAdvisor.isChecking {
          ProgressView().controlSize(.small)
        } else {
          Text("Check")
        }
      }
      .buttonStyle(SettingsHeroButtonStyle(prominent: false))
      .disabled(appUpdateAdvisor.isChecking)
      .accessibilityLabel("Check for updates")
    }
  }

  private func machineRow(_ machine: SettingsMachine) -> some View {
    HStack(spacing: 10) {
      ADESettingsIconTile(symbol: machine.symbol, tint: machine.isLive ? .accent : .slate, size: 28)
      // `title`, as every machine row shows it (`SettingsMachines.swift`), so
      // two installs on one computer line up under the computer's own name.
      Text(machine.title)
        .font(.system(size: 14.5, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.tail)
      // Stable is the default and needs no tag; Beta does, unless the
      // install line beside the name already says it.
      if machine.showsBetaTag {
        ADEKitTag(text: "Beta", tone: .warn)
      }
      Spacer(minLength: 8)
      Text(machine.appVersion.map(adeVersionValue) ?? "—")
        .font(.adeMono(12))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .fixedSize()
      if machineUpdates.isBusy(machine) || machineUpdates.target(for: machine) != nil {
        SettingsMachineUpdateControl(machine: machine, origin: Self.updateOrigin)
          .fixedSize()
      } else if let status = status(machine) {
        ADESettingsStatus(text: status.text, tone: status.tone)
      }
    }
    .padding(.vertical, 6)
    .frame(minHeight: 46)
    .accessibilityElement(children: .contain)
  }

  static let updateOrigin = "settings.general"

  private func status(_ machine: SettingsMachine) -> (text: String, tone: ADEKitTone)? {
    if machine.updating != nil { return ("Updating", .warn) }
    if machine.isPrimary, compatibility == .limited { return ("Update", .warn) }
    if case .connected(.needsUpdate, _) = machine.link { return ("Update", .warn) }
    // Behind, but too old to take an update from here: say so instead of "Live".
    if machineUpdates.needsUpdateOnMachine(machine) { return ("Update on it", .warn) }
    if machine.isLive { return ("Live", .ok) }
    if machine.isAsleep { return ("Asleep", .neutral) }
    return machine.online ? nil : ("Offline", .neutral)
  }

  private static var appVersion: String {
    let info = Bundle.main.infoDictionary
    return info?["CFBundleShortVersionString"] as? String ?? "–"
  }
}

/// The desktop hero's wash (`.ade-gen-hero-wash`): violet, sky and pink glows
/// on a deep base, darkened at the edges so white text reads on it.
struct SettingsAdeHeroWash: View {
  var body: some View {
    ZStack {
      LinearGradient(
        colors: [Color(red: 0.11, green: 0.06, blue: 0.20), Color(red: 0.07, green: 0.05, blue: 0.14), Color(red: 0.05, green: 0.07, blue: 0.15)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      )
      RadialGradient(colors: [Color(red: 0.66, green: 0.33, blue: 0.97).opacity(0.85), .clear], center: UnitPoint(x: 0.08, y: 0.1), startRadius: 0, endRadius: 220)
      RadialGradient(colors: [Color(red: 0.22, green: 0.74, blue: 0.97).opacity(0.55), .clear], center: UnitPoint(x: 0.92, y: 0), startRadius: 0, endRadius: 200)
      RadialGradient(colors: [Color(red: 0.93, green: 0.28, blue: 0.60).opacity(0.45), .clear], center: UnitPoint(x: 0.7, y: 1.1), startRadius: 0, endRadius: 220)
      LinearGradient(colors: [.black.opacity(0.30), .black.opacity(0.05), .black.opacity(0.25)], startPoint: .leading, endPoint: .trailing)
    }
    .accessibilityHidden(true)
  }
}

/// The hero's button: a glassy white plane, or solid white for the one that
/// installs an update (`.ade-gen-hero-btn`).
struct SettingsHeroButtonStyle: ButtonStyle {
  let prominent: Bool
  @Environment(\.isEnabled) private var isEnabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 13.5, weight: .semibold))
      .foregroundStyle(prominent ? Color.black : Color.white)
      .padding(.horizontal, 14)
      .frame(minHeight: 34)
      .background(prominent ? Color.white : Color.white.opacity(configuration.isPressed ? 0.24 : 0.14), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(prominent ? 0 : 0.22), lineWidth: 0.75))
      .opacity(isEnabled ? 1 : 0.6)
  }
}
