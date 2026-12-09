import SwiftUI

/// Settings › Providers: the coding agents of one place, as one native
/// grouped list. The place is picked in the strip at the top — every live
/// computer of the account, then ADE Cloud — and a row opens that provider's
/// one page.
///
/// Mirrors the desktop provider list (`ProvidersSection.tsx`,
/// `providers/descriptors.tsx`, `providerSignInView.ts`): the same names,
/// words and order (what works first, then what asks for something, then what
/// is not set up, folded away).
///
/// A provider's page holds everything about it in that place: its state, its
/// sign-in run from the phone (`ProviderSignInSheet`), the account's sign-ins
/// of that provider, and for Claude and Codex the logins on that computer with
/// their smart switching. API keys are added on the computer.
struct SettingsProvidersPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var logins: ProviderLoginsModel
  @StateObject private var model = SettingsProvidersScopeModel()

  /// The place on screen. Nil follows the first scope, so a page opened before
  /// the fleet answered still lands on the phone's own computer.
  @State private var scopeId: String?

  /// The id the ADE Cloud pill carries: the reserved id every ADE picker uses
  /// for it, so it can never collide with a machine key.
  static let cloudScopeId = ADECloudMachine.id

  /// Kept for the fixture screens that name it (`CloudPreviews`). The page
  /// itself picks a place by id now, so a second computer has a pill of its
  /// own rather than nowhere to go.
  enum ProvidersPlace: Hashable { case machine, cloud }

  init(syncService: SyncService) {
    self.syncService = syncService
    _logins = StateObject(wrappedValue: ProviderLoginsModel(host: syncService))
  }

  private var connected: Bool { syncService.connectionState == .connected }
  private var machine: String { syncService.machineDisplayName }
  /// ADE Cloud is a place only for an account with access, on a machine that can say.
  private var cloudOffered: Bool { syncService.cloudAvailable && syncService.cloudSupported && logins.supported }

  var body: some View {
    let scopes = self.scopes
    let scope = scopes.first { $0.id == scopeId } ?? scopes.first
    ADESettingsPage(route: .providers) {
      if !connected && !syncService.accountHasOwnComputer(account.machines) && account.identity != nil {
        // No computer of the person's own: the providers on ADE Cloud.
        SettingsCloudAccountProviders(syncService: syncService)
      } else if !connected {
        // The account's ADE Cloud providers need no computer of the person's
        // own: with theirs offline, the cloud ones still show and save.
        if account.identity != nil && syncService.cloudSettingsOffered {
          ADESettingsNotice(message: "Connect a machine to change its own providers.", tone: .neutral)
          SettingsCloudAccountProviders(syncService: syncService)
        } else {
          ADESettingsNotice(message: SettingsPageCopy.connectMachine)
        }
      } else if !syncService.supportsRemoteAction("ai.getStatus") {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      } else if let scope {
        SettingsProviderScopeStrip(scopes: scopes, selectedId: Binding(
          get: { scope.id },
          set: { scopeId = $0 }
        ))
        if scope.kind == .cloud {
          ProviderCloudPlace(syncService: syncService, model: logins)
        } else {
          SettingsProviderScopeList(
            syncService: syncService,
            scope: scope,
            model: model,
            logins: logins,
            accountCounts: accountCounts(scope: scope)
          )
        }
      }
    }
    .task(id: connected) {
      guard connected else { return }
      await logins.load()
    }
    // One read per place, and again when the link comes back. `.task(id:)`
    // cancels the last place's read, so switching back and forth cannot leave
    // one machine's answer on another machine's list.
    .task(id: taskKey(scope)) {
      guard connected, let scope, scope.kind == .machine else { return }
      await model.load(scope: scope, syncService: syncService, fleet: fleet)
    }
    .onChange(of: cloudOffered) { _, offered in
      if !offered, scopeId == Self.cloudScopeId { scopeId = nil }
    }
  }

  /// `.task(id:)` keys on the place and the link, so one reconnect reads once.
  private func taskKey(_ scope: SettingsProviderScope?) -> String {
    "\(scope?.id ?? "-")|\(connected)"
  }

  // MARK: - The places

  /// Every place this phone can read providers for: the computer it drives,
  /// each other live computer of the account, then ADE Cloud. The old
  /// two-segment switch had room for one computer and ADE Cloud, so a Mac
  /// Studio and a Windows box beside it were simply missing.
  private var scopes: [SettingsProviderScope] {
    let primaryId = syncService.focusedMachineKey ?? "primary"
    var result = [SettingsProviderScope(
      id: primaryId,
      name: machine,
      kind: .machine,
      live: connected,
      isPrimary: true
    )]
    for other in fleet.machines where other.machineKey != primaryId {
      guard other.state == .live, !syncService.isCloudFleetKey(other.machineKey) else { continue }
      guard fleet.connection(for: other.machineKey)?.supportsAction("ai.getStatus") == true else { continue }
      result.append(SettingsProviderScope(
        id: other.machineKey,
        name: other.name,
        kind: .machine,
        live: true,
        isPrimary: false
      ))
    }
    if cloudOffered {
      result.append(SettingsProviderScope(
        id: Self.cloudScopeId,
        name: Brand.cloudName,
        kind: .cloud,
        live: true,
        isPrimary: false
      ))
    }
    return result
  }

  /// How many logins each provider holds on that computer, from the account
  /// list's own inventory: the badge needs no extra read.
  private func accountCounts(scope: SettingsProviderScope) -> [String: Int] {
    guard let inventory = account.machines.first(where: { $0.machineKey == scope.id })?.inventory else { return [:] }
    var counts: [String: Int] = [:]
    for entry in inventory.providers where entry.accounts > 0 {
      counts[entry.provider] = entry.accounts
    }
    return counts
  }
}

// MARK: - A place

/// One place Providers can show: a computer of the account, or ADE Cloud.
struct SettingsProviderScope: Identifiable, Equatable {
  enum Kind: Equatable { case machine, cloud }

  /// The fleet key of a computer, or `SettingsProvidersPage.cloudScopeId`.
  let id: String
  let name: String
  let kind: Kind
  /// Live right now: the pill carries a dot.
  let live: Bool
  /// The computer this phone drives, read over its own link.
  let isPrimary: Bool

  var symbol: String {
    kind == .cloud ? ADECloudMachine.symbol : "desktopcomputer"
  }
}

/// The place strip at the top of Providers: one pill per computer, then ADE
/// Cloud, the one on screen filled in. It scrolls, so the account's eighth
/// computer is as reachable as its first.
struct SettingsProviderScopeStrip: View {
  let scopes: [SettingsProviderScope]
  @Binding var selectedId: String

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(scopes) { scope in
          pill(scope, selected: scope.id == selectedId)
        }
      }
      .padding(.vertical, 2)
    }
    // The pills sit on the page, not in a card: one row of them, nothing else.
    .scrollClipDisabled()
    .accessibilityLabel("Where to show providers")
  }

  private func pill(_ scope: SettingsProviderScope, selected: Bool) -> some View {
    let shape = Capsule(style: .continuous)
    return Button {
      guard !selected else { return }
      selectedId = scope.id
      ADEHaptics.light()
    } label: {
      HStack(spacing: 7) {
        Image(systemName: scope.symbol)
          .font(.system(size: 12, weight: .semibold))
        Text(scope.name)
          .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
          .lineLimit(1)
        if scope.live {
          ADEKitDot(tone: .ok, size: 6)
        }
      }
      .foregroundStyle(selected ? ADEColor.accent : ADEColor.textSecondary)
      .padding(.horizontal, 12)
      .frame(minHeight: 34)
      .background(selected ? ADEColor.accent.opacity(0.14) : ADEKit.surface, in: shape)
      .overlay(shape.strokeBorder(selected ? ADEColor.accent.opacity(0.45) : ADEKit.edge, lineWidth: selected ? 1 : 0.75))
      .contentShape(shape)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(scope.name)\(scope.live ? ", live" : "")")
    .accessibilityAddTraits(selected ? [.isSelected] : [])
  }
}

// MARK: - One place's list

/// One computer's providers, grouped as the desktop groups them: what works,
/// what needs you, and the rest folded under "Not set up".
struct SettingsProviderScopeList: View {
  let syncService: SyncService
  let scope: SettingsProviderScope
  @ObservedObject var model: SettingsProvidersScopeModel
  @ObservedObject var logins: ProviderLoginsModel
  let accountCounts: [String: Int]
  @EnvironmentObject private var fleet: MachineFleet
  @State private var unsetShown = false

  var body: some View {
    if let status = model.status(for: scope.id) {
      let rows = SettingsProviderRow.build(status: status, disabled: model.disabled(for: scope.id))
      let ready = rows.filter { $0.state == .connected }
      let needsYou = rows.filter { $0.state == .signIn || $0.state == .attention || $0.state == .unknown }
      let unset = rows.filter(\.state.isUnset)
      if !needsYou.isEmpty {
        ADESettingsSection(
          "Needs you",
          hint: "Sign these in on \(scope.name) and your chats can use them.",
          symbol: "exclamationmark.circle",
          tint: .amber
        ) {
          ADESettingsRows {
            ForEach(needsYou) { row in providerRow(row) }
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
            ForEach(ready) { row in providerRow(row) }
          }
        }
      }
      if !unset.isEmpty {
        ADESettingsSection(
          "Not set up · \(unset.count)",
          symbol: "circle.dashed",
          tint: .slate,
          trailing: {
            Button(unsetShown ? "Hide" : "Show") { unsetShown.toggle() }
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel(unsetShown ? "Hide the providers that are not set up" : "Show the providers that are not set up")
          }
        ) {
          if unsetShown {
            ADESettingsRows {
              ForEach(unset) { row in providerRow(row) }
            }
          }
        }
      }
      if let error = model.error(for: scope.id) {
        ADESettingsNotice(message: error, tone: .warn)
      }
    } else if let error = model.error(for: scope.id) {
      ADESettingsNotice(
        message: "Couldn't read the providers on \(scope.name). \(error)",
        actionTitle: "Retry",
        action: { Task { await model.load(scope: scope, syncService: syncService, fleet: fleet, force: true) } }
      )
    } else {
      ADESettingsRows {
        ADESettingsLoadingRow(title: "Checking \(scope.name)…")
      }
    }
  }

  private func providerRow(_ row: SettingsProviderRow) -> some View {
    NavigationLink {
      SettingsProviderDetailPage(
        syncService: syncService,
        row: row,
        logins: logins,
        scope: scope,
        host: host,
        onChanged: { Task { await model.load(scope: scope, syncService: syncService, fleet: fleet, force: true) } }
      )
    } label: {
      SettingsProviderListRow(row: row, accountCount: accountCounts[row.id])
    }
    .buttonStyle(ADEKitRowButtonStyle())
  }

  /// The place's own link, for the commands a provider's page runs there.
  private var host: ProviderAccountsHost? {
    scope.isPrimary ? syncService : fleet.connection(for: scope.id)
  }
}

/// One provider as a native settings row: logo, name, the account or what it
/// needs, and its state. One scannable line each, instead of the two-column
/// card grid that cut both the name and the email.
struct SettingsProviderListRow: View {
  let row: SettingsProviderRow
  var accountCount: Int?
  var showsChevron = true

  var body: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(row.id), size: 30, dimmed: row.state.isUnset)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(row.label)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(row.state.isUnset ? ADEColor.textSecondary : ADEColor.textPrimary)
            .lineLimit(1)
          if let accountCount, accountCount > 1 {
            ADEKitTag(text: "\(accountCount) accounts", keepsCase: true)
          }
        }
        if let fact = row.fact {
          let isEmail = fact.contains("@")
          Text(fact)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(isEmail ? 1 : 2)
            .truncationMode(isEmail ? .middle : .tail)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      ADESettingsStatus(text: row.state.label, tone: row.state.tone)
      if showsChevron { ADESettingsChevron() }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(row.label), \(row.state.label)\(row.fact.map { ", \($0)" } ?? "")")
  }
}

// MARK: - Reading a place

/// Each place's `ai.getStatus`, kept apart by place id so switching pills can
/// never show one computer's providers under another's name.
///
/// The computer this phone drives answers over its own link; any other live
/// computer answers over its roster link, which carries the same action.
@MainActor
final class SettingsProvidersScopeModel: ObservableObject {
  private struct Entry {
    var status: SettingsAiStatus?
    var disabled: Set<String> = []
    var error: String?
  }

  @Published private var entries: [String: Entry] = [:]
  private var loading: Set<String> = []

  func status(for scopeId: String) -> SettingsAiStatus? { entries[scopeId]?.status }
  func disabled(for scopeId: String) -> Set<String> { entries[scopeId]?.disabled ?? [] }
  func error(for scopeId: String) -> String? { entries[scopeId]?.error }

  func load(
    scope: SettingsProviderScope,
    syncService: SyncService,
    fleet: MachineFleet,
    force: Bool = false
  ) async {
    let key = scope.id
    if !force, entries[key]?.status != nil { return }
    if loading.contains(key) { return }
    loading.insert(key)
    defer { loading.remove(key) }
    var entry = entries[key] ?? Entry()
    entry.error = nil
    do {
      entry.status = try await read(scope: scope, syncService: syncService, fleet: fleet)
    } catch {
      entry.error = SyncUserFacingError.message(for: error)
      entries[key] = entry
      return
    }
    // The providers switched off for this project read "Off", as on the
    // desktop. Best effort, and only for the computer the phone drives: the
    // open project is that computer's copy.
    if scope.isPrimary, syncService.activeProjectId != nil, syncService.supportsRemoteAction("projectConfig.get"),
       let config = try? await syncService.fetchProjectChatConfig() {
      entry.disabled = config.disabledProviders
    }
    entries[key] = entry
  }

  private func read(
    scope: SettingsProviderScope,
    syncService: SyncService,
    fleet: MachineFleet
  ) async throws -> SettingsAiStatus {
    if scope.isPrimary {
      return try await syncService.fetchAiSettingsStatus()
    }
    guard let connection = fleet.connection(for: scope.id) else {
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [NSLocalizedDescriptionKey: "\(scope.name) is no longer connected."]
      )
    }
    let raw = try await connection.runProviderAccountsCommand("ai.getStatus", args: [:])
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(SettingsAiStatus.self, from: data)
  }
}

// MARK: - One provider's page

/// One provider in one place, on one page: what it is signed in as, the
/// sign-in the phone can run there, the logins on that computer with their
/// smart switching (Claude and Codex), and the account's sign-ins of that
/// provider. The separate "AI accounts" page used to hold half of this.
struct SettingsProviderDetailPage: View {
  let syncService: SyncService
  let row: SettingsProviderRow
  @ObservedObject var logins: ProviderLoginsModel
  /// The place this page is about. Nil means the computer the phone drives.
  var scope: SettingsProviderScope?
  let onChanged: () -> Void
  @StateObject private var accounts: ProviderAccountsMachine
  @State private var signingIn = false

  init(
    syncService: SyncService,
    row: SettingsProviderRow,
    logins: ProviderLoginsModel,
    scope: SettingsProviderScope? = nil,
    host: ProviderAccountsHost? = nil,
    onChanged: @escaping () -> Void
  ) {
    self.syncService = syncService
    self.row = row
    _logins = ObservedObject(wrappedValue: logins)
    self.scope = scope
    self.onChanged = onChanged
    _accounts = StateObject(wrappedValue: ProviderAccountsMachine(
      id: scope?.id ?? "primary",
      name: scope?.name ?? syncService.machineDisplayName,
      host: host ?? (syncService as ProviderAccountsHost)
    ))
  }

  private var machine: String { scope?.name ?? syncService.machineDisplayName }
  /// The computer the phone drives: only there can it start a sign-in itself.
  private var isPrimary: Bool { scope?.isPrimary ?? true }
  private var kind: WorkProviderSignInKind { workProviderSignInKind(row.id) }
  private var signInAction: String {
    switch kind {
    case .account: return "providerAccounts.loginStart"
    case .antigravity: return "ai.antigravitySignInStart"
    default: return "ai.cliLoginStart"
    }
  }
  private var canSignIn: Bool { isPrimary && kind != .settings && syncService.canInvokeRemoteAction(signInAction) }
  /// Claude and Codex keep several logins on one computer, with one of them
  /// taking new chats. Every other provider has one.
  private var multiAccount: ProviderAccountProvider? { ProviderAccountProvider(rawValue: row.id) }

  var body: some View {
    ADESettingsPage(title: row.label) {
      header

      ADESettingsSection("Sign-in", symbol: "person.badge.key", tint: .violet) {
        ADESettingsRows {
          if let fact = row.fact {
            ADESettingsValueRow(title: row.state == .connected ? "Account" : "State", value: fact)
          }
          if row.state == .notInstalled {
            ADESettingsRow("Not on \(machine) yet", hint: "Download it from Settings › Providers on that computer.")
          } else if row.state == .disabled {
            ADESettingsRow("Off for this project", hint: "Turn it on in the project's chat settings on the computer.")
          } else if kind == .settings {
            ADESettingsRow("Sign in on the computer", hint: "\(row.label) signs in with a key or a sub-provider, in Settings › Providers on \(machine).")
          } else if canSignIn {
            ADESettingsActionRow(
              title: row.state == .connected ? "Sign in again" : "Sign in to \(row.label)",
              symbol: "person.badge.key"
            ) {
              signingIn = true
            }
          } else if !isPrimary {
            ADESettingsRow("Sign in on \(machine)", hint: "This phone drives \(syncService.machineDisplayName). Switch to \(machine) in the project to sign in there from here.")
          } else {
            ADESettingsRow("Sign in from a phone that controls \(machine)", hint: "This phone only watches \(machine).")
          }
        }
      }

      // Claude and Codex keep several logins per computer. The computer says
      // whether it can list them from here; a brain too old to answer simply
      // leaves the section out rather than showing an empty one.
      if let provider = multiAccount, accounts.host?.supportsProviderAccounts == true {
        ProviderAccountsInlineSection(
          provider: provider,
          machine: accounts,
          store: accounts.store(for: provider),
          machineName: machine,
          canChange: accounts.host?.canChangeProviderAccounts == true
        )
      }

      // The account's sign-ins, with "In use here" on the one this computer
      // uses. `logins` reads the computer the phone drives, so the mark means
      // nothing on another computer's page: there the section stays off.
      if isPrimary {
        ProviderMachineSignIns(
          model: logins,
          provider: row.id,
          machineName: machine,
          cloudOn: syncService.cloudAvailable && syncService.cloudSupported
        )
      }
    }
    .sheet(isPresented: $signingIn) {
      ProviderSignInSheet(
        provider: row.id,
        machineName: machine,
        host: syncService,
        expected: row.state == .connected ? row.account : nil,
        readAccount: { [syncService, id = row.id] in
          let status = try? await syncService.fetchAiSettingsStatus()
          let email = status?.providerConnections?[id]?.accountEmail?.trimmingCharacters(in: .whitespacesAndNewlines)
          return email?.isEmpty == false ? email : nil
        },
        onDone: onChanged
      )
      .presentationDetents([.large])
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(row.id), size: 44, dimmed: row.state.isUnset)
      VStack(alignment: .leading, spacing: 3) {
        Text(row.label)
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text("on \(machine)")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
        ADESettingsStatus(text: row.state.label, tone: row.state.tone)
      }
      Spacer(minLength: 0)
    }
    .adeKitCard()
  }
}

// MARK: - Presentation

/// A provider's state (minus "Checking…", which the whole list shows while
/// `ai.getStatus` runs), in the desktop's sign-in words (`providerSignInView.ts`).
enum SettingsProviderState: Int, Comparable {
  case connected, unknown, attention, signIn, notInstalled, disabled

  /// The word next to the dot.
  var label: String {
    switch self {
    case .connected: return "Signed in"
    case .unknown: return "Unknown"
    case .attention: return "Needs attention"
    case .signIn: return "Not signed in"
    case .notInstalled: return "Not downloaded"
    case .disabled: return "Off"
    }
  }

  var tone: ADEKitTone {
    switch self {
    case .connected: return .ok
    case .attention: return .crit
    case .signIn: return .warn
    case .unknown, .notInstalled, .disabled: return .neutral
    }
  }

  /// Folded under "Not set up", as on the desktop.
  var isUnset: Bool { self == .notInstalled || self == .disabled }

  static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// One provider in the list: its desktop name, state and the one fact worth a line.
struct SettingsProviderRow: Identifiable, Equatable {
  let id: String
  let label: String
  let state: SettingsProviderState
  let fact: String?
  /// The signed-in account's email, when the provider records one.
  var account: String? = nil

  private enum Kind { case claude, cli, muse, pi, opencode, acp }

  /// The desktop's provider order (`PROVIDER_DESCRIPTORS`, then the ACP ones).
  private static let catalogue: [(id: String, label: String, kind: Kind)] = [
    ("claude", "Claude Code", .claude),
    ("codex", "Codex CLI", .cli),
    ("cursor", "Cursor", .cli),
    ("droid", "Droid", .cli),
    ("copilot", "GitHub Copilot", .cli),
    ("muse", "Muse Code", .muse),
    ("pi", "Pi", .pi),
    ("opencode", "OpenCode", .opencode),
    ("qwen", "Qwen Code", .acp),
    ("kimi", "Kimi", .acp),
    ("grok", "Grok", .acp),
    ("devin", "Devin", .acp),
    ("antigravity", "Antigravity", .acp),
  ]

  /// Every provider, sorted by state and then by the desktop's order.
  static func build(status: SettingsAiStatus, disabled: Set<String>) -> [SettingsProviderRow] {
    let built: [(order: Int, row: SettingsProviderRow)] = catalogue.enumerated().map {
      (order: $0.offset, row: makeRow($0.element.id, label: $0.element.label, kind: $0.element.kind, status: status, disabled: disabled))
    }
    return built
      .sorted { lhs, rhs in
        lhs.row.state == rhs.row.state ? lhs.order < rhs.order : lhs.row.state < rhs.row.state
      }
      .map(\.row)
  }

  private static func makeRow(
    _ id: String,
    label: String,
    kind: Kind,
    status: SettingsAiStatus,
    disabled: Set<String>
  ) -> SettingsProviderRow {
    if disabled.contains(id) {
      return SettingsProviderRow(id: id, label: label, state: .disabled, fact: nil)
    }
    let connection = status.providerConnections?[id]
    // Whether a chat can run now, and whether ADE's copy of the runtime is
    // there; the host's sign-in word then decides (`signInStatusView`).
    var connected = false
    var detected = false
    var problem: String?
    switch kind {
    case .claude:
      let claude = status.availableProviders?.claude
      detected = claude?.binary?.present == true
      connected = detected && claude?.auth?.ready == true
    case .opencode:
      if status.opencodeBinaryInstalled == false {
        return SettingsProviderRow(id: id, label: label, state: .notInstalled, fact: nil)
      }
      if let error = trimmed(status.opencodeInventoryError) {
        return SettingsProviderRow(id: id, label: label, state: .attention, fact: error)
      }
      return SettingsProviderRow(id: id, label: label, state: .connected, fact: trimmed(connection?.accountEmail), account: trimmed(connection?.accountEmail))
    case .muse:
      detected = connection?.runtimeDetected == true
      connected = connection?.runtimeAvailable == true && connection?.authAvailable == true
    case .pi:
      let installation = status.piInstallation
      connected = connection?.runtimeAvailable == true
      detected = installation?.installed == true || connection?.runtimeDetected == true
      if installation?.installed == true, installation?.sdkAvailable != true, !connected {
        problem = trimmed(connection?.blocker) ?? "Pi is installed but \(Brand.name) can't load it."
        return SettingsProviderRow(id: id, label: label, state: .attention, fact: problem)
      }
    case .cli:
      connected = connection?.runtimeAvailable == true
      detected = connection?.runtimeDetected == true || connection?.authAvailable == true
    case .acp:
      connected = connection?.runtimeAvailable == true
      detected = connection?.runtimeDetected == true
    }
    let word = connection?.signInState ?? "signed-out"
    let account = trimmed(connection?.accountEmail)
    let state: SettingsProviderState
    if connected {
      state = word == "unknown" ? .unknown : .connected
    } else if !detected {
      state = .notInstalled
    } else if word == "signed-in" {
      // A saved sign-in the runtime can't use yet: something else is wrong.
      state = .attention
      problem = trimmed(connection?.blocker)
    } else if word == "unknown" {
      state = .unknown
    } else {
      state = .signIn
    }
    let fact: String?
    switch state {
    case .connected: fact = account
    case .attention: fact = problem ?? account
    case .unknown: fact = "\(Brand.name) can't tell from here"
    case .signIn, .notInstalled, .disabled: fact = nil
    }
    return SettingsProviderRow(id: id, label: label, state: state, fact: fact, account: account)
  }

  private static func trimmed(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    return value
  }
}
