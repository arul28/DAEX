import SwiftUI

// The account's projects on the Hub. The account list says which projects
// exist; the machines say where each one has a folder and what runs there.
// A Hub card that a machine already shows (the workspace owner's catalog, or
// another machine's roster) is matched to its account project; a project no
// card shows becomes a card of its own, so an account with no computer, or
// with every computer offline, still lists its projects.

// MARK: - Join

/// One machine folder behind a Hub card: the account machine key and that
/// machine's registry id of the folder.
struct HubAccountCopyRef: Hashable {
  let accountMachineKey: String
  let checkoutId: String
}

/// A Hub card as the join sees it.
struct HubAccountJoinCard: Equatable {
  let cardId: String
  /// Its address (`accountProjectIdentities`): `owner/name` on github.com, the
  /// whole address of a project DAEX hosts, nil for any other origin.
  let repoIdentity: String?
  let copies: [HubAccountCopyRef]
  /// The account project a machine says the card's folder is a copy of
  /// (newer brains), or the one `HubAccountResolver` found for it.
  var accountProjectId: String? = nil
}

struct HubAccountJoin: Equatable {
  /// Card id -> the account project it shows.
  var accountIdByCardId: [String: String] = [:]
  /// Projects on the account that no card shows, in the list's order.
  var unmatchedProjects: [AccountProject] = []
  /// Cards of repositories that were removed from the account.
  var hiddenCardIds: Set<String> = []
  /// Repositories a machine shows that the list does not name yet.
  var unknownIdentities: Set<String> = []
  /// Cards of a project another card already shows (a second folder of the
  /// same repository): card id -> that project. The Hub lists the project
  /// once; these folders stay reachable from the project's copies.
  var duplicateCardIds: [String: String] = [:]
}

/// Pure: match Hub cards to account projects. For each card, in order:
/// 0. the account project id a machine sent (or the resolver found): a live
///    project claims the card, a merged one claims it as the project it
///    became, a removed one hides it; an id the list does not hold yet asks
///    for a list read and falls through;
/// 1. one of its folders is a copy on the account (machine key + registry id);
/// 2. its GitHub `owner/name` is the project's address or an old address.
/// The first card that claims a project keeps it; a later card is a
/// duplicate of it (one row per account project). A card that matches no live project but names a removed one
/// (by a copy it had, or by its address) is hidden. Only github.com addresses match by name, because a machine's
/// catalog drops the host.
func hubJoinAccountProjects(
  cards: [HubAccountJoinCard],
  live: [AccountProject],
  removed: [AccountProject],
  merged: [String: String] = [:]
) -> HubAccountJoin {
  var join = HubAccountJoin()
  // The same tables the fleet merge resolves folders with.
  let index = hubAccountResolver(live: live, removed: removed, merged: merged, accountMachineKey: { _ in nil })

  var claimed = Set<String>()
  for card in cards {
    if let sent = card.accountProjectId {
      let id = merged[sent] ?? sent
      if index.liveIds.contains(id) {
        if claimed.insert(id).inserted {
          join.accountIdByCardId[card.cardId] = id
        } else {
          join.duplicateCardIds[card.cardId] = id
        }
        continue
      }
      if index.removedIds.contains(id) {
        join.hiddenCardIds.insert(card.cardId)
        continue
      }
      join.unknownIdentities.insert("id:\(id)")
    }
    let byCopy = card.copies.lazy.compactMap { index.projectByCopy[$0] }.first
    let byName = card.repoIdentity.flatMap { index.projectByIdentity[$0] }
    if let projectId = byCopy ?? byName {
      if claimed.insert(projectId).inserted {
        join.accountIdByCardId[card.cardId] = projectId
      } else {
        join.duplicateCardIds[card.cardId] = projectId
      }
      continue
    }
    if card.copies.contains(where: { index.removedByCopy[$0] != nil }) {
      join.hiddenCardIds.insert(card.cardId)
      continue
    }
    if let identity = card.repoIdentity {
      if index.removedByIdentity[identity] != nil {
        join.hiddenCardIds.insert(card.cardId)
      } else {
        join.unknownIdentities.insert(identity)
      }
    }
  }
  join.unmatchedProjects = live.filter { !claimed.contains($0.id) }
  return join
}

/// Every github.com `owner/name` (lowercased) a project answers to: its
/// current owner and name, then each address in `aliases`.
func accountProjectGitHubIdentities(_ project: AccountProject) -> [String] {
  guard project.isGitHub else { return [] }
  var identities: [String] = []
  if project.host.lowercased() == "github.com",
     let current = workRepoIdentity(owner: project.owner, name: project.name) {
    identities.append(current)
  }
  for alias in project.aliases {
    guard let parsed = accountRepoKeyParts(alias), parsed.host == "github.com" else { continue }
    let identity = "\(parsed.owner)/\(parsed.name)".lowercased()
    if !identities.contains(identity) { identities.append(identity) }
  }
  return identities
}

/// Every address a project answers to: its github.com names, and the address
/// of one that DAEX hosts, or hosted before it went to GitHub (an alias).
/// The account server has the same rule (`projectKeysOf`).
func accountProjectIdentities(_ project: AccountProject) -> [String] {
  var identities = accountProjectGitHubIdentities(project)
  for key in [project.canonicalCloudOrigin ?? ""] + project.aliases {
    guard let address = hostedRepoIdentity(originUrl: AccountProject.normalizeCloudOrigin(key)),
          !identities.contains(address) else { continue }
    identities.append(address)
  }
  return identities
}

/// `repo:<host>/<owner>/<name>` into its parts, host lowercased.
func accountRepoKeyParts(_ key: String) -> (host: String, owner: String, name: String)? {
  guard key.hasPrefix("repo:") else { return nil }
  let parts = key.dropFirst("repo:".count).split(separator: "/", omittingEmptySubsequences: true).map(String.init)
  guard parts.count == 3 else { return nil }
  return (parts[0].lowercased(), parts[1], parts[2])
}

/// `owner/name`, lowercased, for an origin on github.com only. A roster's
/// origin can be any host, and only github.com addresses may match by name.
func hubGitHubRepoIdentity(originUrl: String?) -> String? {
  guard workRepoHost(originUrl: originUrl) == "github.com" else { return nil }
  return workRepoIdentity(originUrl: originUrl)
}

/// The whole address of a project that DAEX hosts
/// (`git.ade-app.dev/p/<slug>`), nil on any other host. Never an `owner/name`:
/// a GitHub account can be called `p`.
func hostedRepoIdentity(originUrl: String?) -> String? {
  guard let host = workRepoHost(originUrl: originUrl), hostedRepoHosts.contains(host),
        let path = workRepoIdentity(originUrl: originUrl) else { return nil }
  return "\(host)/\(path)"
}

private let hostedRepoHosts: Set<String> = ["git.ade-app.dev", "git-dev.ade-app.dev"]

/// The address a roster's origin may match an account project by.
func hubRepoIdentity(originUrl: String?) -> String? {
  hubGitHubRepoIdentity(originUrl: originUrl) ?? hostedRepoIdentity(originUrl: originUrl)
}

/// The lowercase host of a git origin in any common form (`www.` and `ssh.`
/// of github.com read as `github.com`). A roster's normalized origin
/// (`github.com/owner/name`, no scheme) names the host first.
func workRepoHost(originUrl: String?) -> String? {
  guard let rawStr = originUrl, !rawStr.isEmpty else { return nil }
  let raw: Substring = (rawStr.first?.isWhitespace == true || rawStr.last?.isWhitespace == true)
    ? Substring(rawStr.trimmingCharacters(in: .whitespacesAndNewlines))
    : rawStr[...]
  guard !raw.isEmpty else { return nil }
  let host: String?
  if let schemeEnd = raw.range(of: "://") {
    let rest = raw[schemeEnd.upperBound...]
    let authorityEnd = rest.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? rest.endIndex
    let authority = rest[..<authorityEnd]
    let simpleAsciiHost = !authority.isEmpty && authority.utf8.allSatisfy { b in
      (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || (b >= 48 && b <= 57) || b == 45 || b == 46
    }
    if simpleAsciiHost {
      host = authority.lowercased()
    } else {
      host = URL(string: String(raw))?.host?.lowercased()
    }
  } else if let colon = raw.firstIndex(of: ":") {
    let beforeColon = raw[..<colon]
    host = beforeColon.split(separator: "@").last.map { $0.lowercased() }
  } else if let slash = raw.firstIndex(of: "/") {
    let first = raw[..<slash]
    host = first.isEmpty ? nil : first.lowercased()
  } else {
    host = nil
  }
  return host == "www.github.com" || host == "ssh.github.com" ? "github.com" : host
}

// MARK: - Resolver

/// Finds the account project of one machine folder, for the fleet merge (so
/// one project on several computers is one card) and the join.
struct HubAccountResolver {
  var liveIds: Set<String> = []
  var removedIds: Set<String> = []
  var mergedTargets: [String: String] = [:]
  var projectByCopy: [HubAccountCopyRef: String] = [:]
  var projectByIdentity: [String: String] = [:]
  /// The copies a removed project had (`AccountProjectListState.removedCopies`).
  var removedByCopy: [HubAccountCopyRef: String] = [:]
  var removedByIdentity: [String: String] = [:]
  /// Fleet key -> account machine key.
  var accountMachineKey: (String) -> String? = { _ in nil }

  /// In order: the id the machine sent (a merged id becomes the project it
  /// became); the copy table; the address of a live project; then
  /// a removed project by a copy it had or by its address (so the join hides
  /// it). Nil when nothing names it.
  func accountProjectId(fleetKey: String?, checkoutId: String, repoIdentity: String?, sentId: String?) -> String? {
    if let sentId, !sentId.isEmpty { return mergedTargets[sentId] ?? sentId }
    let copy = fleetKey.flatMap(accountMachineKey).map { HubAccountCopyRef(accountMachineKey: $0, checkoutId: checkoutId) }
    if let copy, let id = projectByCopy[copy] { return id }
    if let repoIdentity, let id = projectByIdentity[repoIdentity] { return id }
    if let copy, let id = removedByCopy[copy] { return id }
    return repoIdentity.flatMap { removedByIdentity[$0] }
  }
}

/// Pure: the resolver for an account list.
func hubAccountResolver(
  live: [AccountProject],
  removed: [AccountProject],
  merged: [String: String],
  accountMachineKey: @escaping (String) -> String?
) -> HubAccountResolver {
  var resolver = HubAccountResolver(
    liveIds: Set(live.map(\.id)),
    removedIds: Set(removed.map(\.id)),
    mergedTargets: merged,
    accountMachineKey: accountMachineKey
  )
  for project in live {
    for copy in project.copies {
      let ref = HubAccountCopyRef(accountMachineKey: copy.machineKey, checkoutId: copy.checkoutId)
      if resolver.projectByCopy[ref] == nil { resolver.projectByCopy[ref] = project.id }
    }
    for identity in accountProjectIdentities(project) where resolver.projectByIdentity[identity] == nil {
      resolver.projectByIdentity[identity] = project.id
    }
  }
  for project in removed {
    for copy in project.copies {
      let ref = HubAccountCopyRef(accountMachineKey: copy.machineKey, checkoutId: copy.checkoutId)
      if resolver.projectByCopy[ref] == nil, resolver.removedByCopy[ref] == nil { resolver.removedByCopy[ref] = project.id }
    }
    for identity in accountProjectIdentities(project)
    where resolver.projectByIdentity[identity] == nil && resolver.removedByIdentity[identity] == nil {
      resolver.removedByIdentity[identity] = project.id
    }
  }
  return resolver
}

// MARK: - Account-only cards

/// The Hub card of a project that no reachable machine shows: the account's
/// name, and the icon a machine showed last. Only a GitHub project names a
/// repository: the pull request list reads GitHub with this owner and name.
func hubAccountProjectSummary(_ project: AccountProject, display: AccountProjectDisplay?) -> MobileProjectSummary {
  MobileProjectSummary(
    id: project.id,
    displayName: project.name,
    repoOwner: project.isGitHub ? project.owner : nil,
    repoName: project.isGitHub ? project.name : nil,
    defaultBaseRef: project.defaultBranch,
    iconDataUrl: display?.iconDataUrl,
    laneCount: 0,
    isAvailable: false,
    isCached: false
  )
}

/// The account machines that hold a folder of the project, one per machine,
/// the main folder first.
func accountProjectCopyMachines(_ project: AccountProject, machines: [AccountMachine]) -> [(copy: AccountProjectCopy, machine: AccountMachine?)] {
  var seen = Set<String>()
  let ordered = project.copies.sorted { lhs, rhs in
    if lhs.isMain != rhs.isMain { return lhs.isMain }
    return lhs.lastSeenAt > rhs.lastSeenAt
  }
  return ordered.compactMap { copy in
    guard seen.insert(copy.machineKey).inserted else { return nil }
    return (copy, machines.first { $0.machineKey == copy.machineKey })
  }
}

/// The quiet status of a card no reachable computer shows. Where the project
/// is stored is its subtitle; which computers hold it never shows on a card.
func hubAccountProjectNote(hasOwnComputer: Bool = true) -> String {
  // With no computer of their own, a chat starts a computer on DAEX Cloud.
  hasOwnComputer ? "No agents" : "Chats run on \(Brand.cloudName)"
}

// MARK: - What the Hub says beside the projects

/// At most one status, in the project list's header row (`HubProjectsHeader`).
enum HubAccountNotice: Equatable {
  /// The account list could not be read; the saved list shows.
  case savedProjects
  /// The computer the phone is on installs an update. `line` names it.
  case updating(line: String)
  /// The phone has a computer, but none is reachable. `byUser`: the user
  /// disconnected it. `failed`: the last attempt to reach it failed.
  case noComputerOnline(machineName: String?, lastSeen: String?, failed: Bool, byUser: Bool, cloud: Bool = false)

  /// The few words the header row has room for.
  var title: String {
    switch self {
    case .savedProjects: return "Saved list"
    case .updating(let line): return line
    case .noComputerOnline(let name, _, let failed, let byUser, _):
      if failed { return name.map { "Can’t reach \($0)" } ?? "Can’t reach your computer" }
      if byUser { return "Disconnected" }
      return name.map { "\($0) is offline" } ?? "No computer online"
    }
  }

  var message: String {
    switch self {
    case .savedProjects:
      return "\(Brand.name) could not reach your account. The list may be out of date."
    case .updating:
      return "Actions work again when the update finishes."
    case .noComputerOnline(_, let lastSeen, let failed, let byUser, let cloud):
      // An ADE Cloud computer sleeps and wakes on its own: nobody starts ADE on it.
      if cloud {
        if failed { return "\(Brand.cloudName) didn't answer. Check that this phone is online, then reconnect." }
        return "Its computer is asleep or restarting. Reconnect, or send a message: it wakes in about 20 seconds."
      }
      if failed { return "Check that \(Brand.name) is running on it and that both are online." }
      if byUser { return "Reconnect to run agents. Your projects stay here." }
      if let lastSeen { return "Last seen \(lastSeen). Start \(Brand.name) on it to run agents." }
      return "Start \(Brand.name) on it to run agents. Your projects stay here."
    }
  }

  var tone: ADEKitTone {
    switch self {
    case .savedProjects, .updating: return .warn
    case .noComputerOnline(_, _, let failed, _, _): return failed ? .crit : .neutral
    }
  }
}

/// What the grid says when it has no card.
enum HubAccountEmptyKind: Equatable {
  /// The first read of the account list is running.
  case loading
  /// The first read failed and nothing is saved.
  case cantLoad
  /// A computer is connecting and has shown nothing yet.
  case connecting
  /// The account has no projects.
  case noProjects(hasComputer: Bool, canAddProject: Bool)
  /// The machine-only Hub (signed out, or an older server): a connected
  /// machine with no projects.
  case machineEmpty
}

struct HubAccountStatusInputs: Equatable {
  /// The account list decides which projects exist.
  var governedByAccount: Bool
  var listPhase: AccountProjectStore.Phase
  var listHasSavedCopy: Bool
  var workspaceLinkState: RemoteConnectionState
  var workspaceOwnerDisconnected: Bool
  /// "Updating Studio…" while it installs an update.
  var workspaceUpdatingLine: String? = nil
  var workspaceMachineName: String?
  var workspaceLastSeen: String?
  /// The workspace owner is one of the account's ADE Cloud computers: it
  /// wakes on its own, so nobody has to start ADE on it.
  var workspaceLinkIsCloud: Bool = false
  var anyFleetMachineLive: Bool
  var anyFleetMachineConnecting: Bool
  /// The phone holds a pairing it can reconnect with (any connection).
  var hasPairedComputer: Bool
  var accountHasComputers: Bool
  var hasCards: Bool
  var canAddProject: Bool
}

/// Pure: the one notice beside the projects, if any. A failed list read comes
/// first (it explains why the list may be old), then the computers.
func hubAccountNotice(_ inputs: HubAccountStatusInputs) -> HubAccountNotice? {
  guard inputs.hasCards else { return nil }
  if inputs.governedByAccount, inputs.listPhase == .offline, inputs.listHasSavedCopy {
    return .savedProjects
  }
  if inputs.workspaceLinkState == .connected || inputs.anyFleetMachineLive { return nil }
  if let line = inputs.workspaceUpdatingLine { return .updating(line: line) }
  // Connections establish quietly in the background while project cards stay
  // immediately tappable.
  if inputs.workspaceLinkState == .connecting || inputs.anyFleetMachineConnecting {
    return nil
  }
  // A failed connect names its computer even before the phone saved a
  // pairing (an Open from a project's sheet), so the line matches the header.
  let failedAttempt = inputs.workspaceLinkState == .error && inputs.workspaceMachineName != nil
  if inputs.hasPairedComputer || failedAttempt {
    return .noComputerOnline(
      machineName: inputs.workspaceMachineName,
      lastSeen: inputs.workspaceLastSeen,
      failed: inputs.workspaceLinkState == .error,
      byUser: inputs.workspaceOwnerDisconnected,
      cloud: inputs.workspaceLinkIsCloud
    )
  }
  // This phone not connected to the account's computers is no problem to
  // report: chats run on ADE Cloud from each project, and a computer of the
  // account connects from the machine menu. The old "No computer connected"
  // card read as a requirement, so nothing shows here.
  return nil
}

/// Pure: what an empty grid says.
func hubAccountEmptyKind(_ inputs: HubAccountStatusInputs) -> HubAccountEmptyKind {
  let computerConnecting = inputs.workspaceLinkState == .connecting || inputs.anyFleetMachineConnecting
  guard inputs.governedByAccount else {
    return inputs.workspaceLinkState == .connected ? .machineEmpty : .connecting
  }
  if !inputs.listHasSavedCopy {
    switch inputs.listPhase {
    case .loading: return computerConnecting ? .connecting : .loading
    case .offline: return .cantLoad
    default: break
    }
  }
  if computerConnecting { return .connecting }
  return .noProjects(
    hasComputer: inputs.hasPairedComputer || inputs.accountHasComputers,
    canAddProject: inputs.canAddProject
  )
}

/// One formatter for every copy row and status line (a new one per row is
/// slow to make).
private let hubAccountRelativeTimeFormatter: RelativeDateTimeFormatter = {
  let formatter = RelativeDateTimeFormatter()
  formatter.unitsStyle = .full
  return formatter
}()

/// "2 hours ago" for an epoch-ms time; nil when unknown.
func hubAccountRelativeTime(epochMs: Double?, now: Date = Date()) -> String? {
  guard let epochMs, epochMs > 0 else { return nil }
  return hubAccountRelativeTimeFormatter.localizedString(for: Date(timeIntervalSince1970: epochMs / 1000), relativeTo: now)
}

// MARK: - Views

/// The status in the project list's header row: a dot and a few words. A tap
/// says the rest and offers what to do. It shares the row, so a link that
/// comes and goes never moves the projects.
struct HubAccountNoticeMenu: View {
  let notice: HubAccountNotice
  var onRetryList: () -> Void = {}
  var onReconnect: () -> Void = {}
  var onOpenSettings: () -> Void = {}

  var body: some View {
    ADEMenu {
      Section(notice.message) {
        switch notice {
        case .savedProjects:
          Button(action: onRetryList) { Label("Try again", systemImage: "arrow.clockwise") }
        case .updating:
          Button(action: onOpenSettings) { Label("Connection settings", systemImage: "gearshape") }
        case .noComputerOnline:
          Button(action: onReconnect) { Label("Reconnect", systemImage: "arrow.clockwise") }
          Button(action: onOpenSettings) { Label("Connection settings", systemImage: "gearshape") }
        }
      }
    } label: {
      HStack(spacing: 5) {
        ADEKitDot(tone: notice.tone, size: 6)
        Text(notice.title)
          .lineLimit(1)
          .truncationMode(.middle)
        Image(systemName: "chevron.down")
          .font(.system(size: 9, weight: .semibold))
      }
      .font(.system(size: 13, weight: .medium))
      .foregroundStyle(ADEColor.textSecondary)
      .frame(minHeight: 32)
      .contentShape(Rectangle())
    }
    .accessibilityLabel("\(notice.title). \(notice.message)")
  }
}

/// The grid with no card: why, and the one thing to do.
struct HubAccountEmptyCard: View {
  let kind: HubAccountEmptyKind
  var onRetryList: () -> Void = {}
  var onConnectComputer: () -> Void = {}
  var onAddProject: () -> Void = {}
  var onRepoAdded: () -> Void = {}

  var body: some View {
    switch kind {
    case .loading:
      ADELoadingStateView(title: "Loading your projects…")
    case .connecting:
      HubConnectingCard()
    case .machineEmpty:
      HubEmptyProjectsCard()
    case .cantLoad:
      ADEEmptyStateView(
        symbol: "wifi.exclamationmark",
        title: "Can’t load your projects",
        message: "Connect to the internet, then try again.",
        tint: ADEColor.warning,
        centered: true
      ) {
        Button("Try again", action: onRetryList)
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      }
    case .noProjects(let hasComputer, let canAddProject):
      if canAddProject && !hasComputer {
        HubGuidedStartCard(
          onSearchAll: onAddProject,
          onConnectComputer: onConnectComputer,
          onRepoAdded: onRepoAdded
        )
      } else {
        ADEEmptyStateView(
          symbol: "folder.badge.plus",
          title: "No projects yet",
          message: canAddProject
            ? "Say what you want to build below, or open a project you have."
            : "Start a project or open an existing one.",
          centered: true
        ) {
          if canAddProject {
            Button("New or open project", action: onAddProject)
              .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
          } else if !hasComputer {
            Button("Connect a computer", action: onConnectComputer)
              .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
          }
        }
      }
    }
  }
}

/// Native first-run start view for zero-project / zero-computer iPhone accounts:
/// sits directly on the atmospheric canvas (no nested wireframe card), lists
/// recent GitHub repos in a native grouped list when connected (1 tap straight
/// into the workspace composer). Without GitHub it leads with a new project,
/// which needs no GitHub, and offers Connect GitHub and a computer below it.
struct HubGuidedStartCard: View {
  #if DEBUG
  @MainActor static var previewRepos: [GitHubDirectRepository]?
  #endif

  let onSearchAll: () -> Void
  let onConnectComputer: () -> Void
  let onRepoAdded: () -> Void

  @Environment(\.colorScheme) private var scheme
  @ObservedObject private var github = GitHubAccountConnection.shared
  @State private var repos: [GitHubDirectRepository] = []
  @State private var loadingRepos = false
  @State private var addingRepoId: String?
  @State private var errorText: String?

  private var primaryButtonBrand: Color {
    scheme == .dark ? .white : ADEColor.accentDeep
  }

  private var primaryButtonInk: Color {
    scheme == .dark ? ADEColor.pageBackground : .white
  }

  var body: some View {
    VStack(spacing: 22) {
      VStack(spacing: 12) {
        if github.state.isConnected {
          ADEStateMedallion(
            tint: ADEColor.accent,
            diameter: 52,
            symbol: "folder.badge.plus"
          )
        } else {
          ADEBrandGlyphHero(height: 44)
            .padding(.vertical, 6)
            .background {
              RadialGradient(
                colors: [ADEColor.accent.opacity(scheme == .dark ? 0.24 : 0.12), ADEColor.accent.opacity(0)],
                center: .center,
                startRadius: 0,
                endRadius: 68
              )
              .frame(width: 136, height: 136)
              .allowsHitTesting(false)
            }
        }
        VStack(spacing: 5) {
          Text("Start a project")
            .font(.title3.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .multilineTextAlignment(.center)
            .accessibilityAddTraits(.isHeader)
          Text(github.state.isConnected
            ? "Say what you want to build below, or open a repository."
            : "Say what you want to build below. You don't need GitHub.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(.horizontal, 8)

      Button("New or open project", action: onSearchAll)
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        .accessibilityIdentifier("Hub.StartCard.NewProject")
      if github.state.isConnected {
        if loadingRepos && repos.isEmpty {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Loading your repositories…")
              .font(.footnote)
              .foregroundStyle(ADEColor.textMuted)
          }
          .padding(.vertical, 16)
        } else if repos.isEmpty {
          Button(action: onSearchAll) {
            Label("Choose a repository", systemImage: "folder.badge.plus")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(primaryButtonInk)
              .frame(maxWidth: .infinity, minHeight: 50)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: primaryButtonBrand))
          .accessibilityIdentifier("Hub.StartCard.PickRepo")
        } else {
          VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
              Text("RECENT REPOS")
                .font(.caption2.weight(.semibold))
                .tracking(0.6)
                .foregroundStyle(ADEColor.textMuted)
              Spacer()
              Button("Search all", action: onSearchAll)
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.accentText)
                .buttonStyle(.plain)
                .accessibilityIdentifier("Hub.StartCard.SearchAll")
            }
            .padding(.horizontal, 4)

            VStack(spacing: 0) {
              ForEach(Array(repos.prefix(5).enumerated()), id: \.element.id) { index, repo in
                if index > 0 {
                  Divider()
                    .overlay(ADEKit.edge)
                    .padding(.leading, 54)
                }
                Button {
                  Task { await addRepo(repo) }
                } label: {
                  HStack(spacing: 12) {
                    Image(systemName: repo.isPrivate ? "lock.fill" : "book.closed")
                      .font(.system(size: 13, weight: .medium))
                      .foregroundStyle(ADEColor.textSecondary)
                      .frame(width: 30, height: 30)
                      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                    VStack(alignment: .leading, spacing: 2) {
                      Text(repo.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ADEColor.textPrimary)
                        .lineLimit(1)
                      Text(repo.owner)
                        .font(.caption)
                        .foregroundStyle(ADEColor.textMuted)
                        .lineLimit(1)
                    }

                    Spacer(minLength: 8)

                    if addingRepoId == repo.id {
                      ProgressView().controlSize(.small)
                    } else {
                      if let pushed = relativePushed(repo.pushedAt) {
                        Text(pushed)
                          .font(.caption2.monospacedDigit())
                          .foregroundStyle(ADEColor.textMuted)
                      }
                      Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(ADEColor.textMuted.opacity(0.75))
                    }
                  }
                  .padding(.horizontal, 12)
                  .padding(.vertical, 10)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(addingRepoId != nil)
                .accessibilityIdentifier("Hub.StartCard.Repo.\(index)")
              }
            }
            .background(
              ADEKit.surface.opacity(scheme == .dark ? 0.62 : 0.92),
              in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
            .overlay {
              RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(ADEKit.edge, lineWidth: 0.75)
                .allowsHitTesting(false)
            }
          }
        }
      } else {
        VStack(alignment: .leading, spacing: 8) {
          Text("Already have a project?")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 4)

          VStack(spacing: 0) {
            if github.state != .unsupported {
              startRow(
                title: github.connecting ? "Finish on GitHub..." : "Connect GitHub",
                detail: "Open one of your repositories",
                busy: github.connecting,
                action: { Task { await github.connect() } }
              ) {
                ADEProviderMark(assetName: "ProviderGitHub", size: 16)
              }
              .accessibilityIdentifier("Hub.StartCard.ConnectGitHub")
              Divider()
                .overlay(ADEKit.edge)
                .padding(.leading, 58)
            }
            startRow(
              title: "Pair a computer",
              detail: "Open folders already on your computer",
              action: onConnectComputer
            ) {
              Image(systemName: "desktopcomputer")
                .font(.system(size: 14, weight: .medium))
            }
            .accessibilityIdentifier("Hub.StartCard.ConnectComputer")
          }
          .background(
            ADEKit.surface.opacity(scheme == .dark ? 0.62 : 0.92),
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
          )
          .overlay {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
              .strokeBorder(ADEKit.edge, lineWidth: 0.75)
              .allowsHitTesting(false)
          }
        }
      }

      if let displayedError = errorText ?? github.problem {
        VStack(spacing: 6) {
          Text(displayedError)
            .font(.caption)
            .foregroundStyle(ADEColor.dangerText)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
          if github.state.isConnected && repos.isEmpty && !loadingRepos {
            Button("Try again") {
              Task { await loadRepos() }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .buttonStyle(.plain)
          }
        }
      }

      if github.state.isConnected {
        Button("Pair a computer", action: onConnectComputer)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
          .frame(minHeight: 36)
          .buttonStyle(.plain)
          .accessibilityIdentifier("Hub.StartCard.ConnectComputer")
      }
    }
    .frame(maxWidth: 380)
    .frame(maxWidth: .infinity)
    .padding(.horizontal, 8)
    .padding(.vertical, 12)
    .task(id: "\(github.state.isConnected)|\(github.installationsRevision)") {
      #if DEBUG
      if let seeded = Self.previewRepos {
        repos = seeded
        return
      }
      #endif
      await github.refreshStatus()
      if github.state.isConnected { await loadRepos() }
    }
  }

  /// One quiet way to code that already exists, under the New project button.
  private func startRow(
    title: String,
    detail: String,
    busy: Bool = false,
    action: @escaping () -> Void,
    @ViewBuilder icon: () -> some View
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 12) {
        icon()
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 32, height: 32)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(detail)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .multilineTextAlignment(.leading)
        Spacer(minLength: 8)
        if busy {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(busy)
  }

  private func loadRepos() async {
    guard !loadingRepos else { return }
    loadingRepos = true
    errorText = nil
    defer { loadingRepos = false }
    switch await GitHubDirectClient.shared.listRepositories() {
    case .success(let list):
      repos = list.sorted { ($0.pushedAt ?? "") > ($1.pushedAt ?? "") }
    case .failure(let error):
      let detail = (error as? LocalizedError)?.errorDescription ?? ""
      errorText = detail.isEmpty ? "Couldn't load your GitHub repositories." : detail
    }
  }

  private func addRepo(_ repo: GitHubDirectRepository) async {
    guard addingRepoId == nil else { return }
    addingRepoId = repo.id
    errorText = nil
    defer { addingRepoId = nil }
    do {
      _ = try await AccountProjectStore.shared.add(
        AccountProjectIdentity(owner: repo.owner, name: repo.name, defaultBranch: repo.defaultBranch)
      )
      ADEHaptics.light()
      ProductAnalytics.shared.captureOnboardingAction(.startCardRepoTapped, outcome: ADEAnalyticsOutcome.completed.rawValue)
      onRepoAdded()
    } catch {
      ADEHaptics.error()
      errorText = (error as? LocalizedError)?.errorDescription ?? "Couldn't add \(repo.name). Try again."
    }
  }

  private static let isoFractionalParser: ISO8601DateFormatter = {
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return parser
  }()

  private static let isoPlainParser = ISO8601DateFormatter()

  private static let relativeDateFormatter: RelativeDateTimeFormatter = {
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .abbreviated
    return formatter
  }()

  private func relativePushed(_ iso: String?) -> String? {
    guard let iso, !iso.isEmpty else { return nil }
    guard let date = Self.isoFractionalParser.date(from: iso) ?? Self.isoPlainParser.date(from: iso) else {
      return nil
    }
    return Self.relativeDateFormatter.localizedString(for: date, relativeTo: Date())
  }
}

// MARK: - Copy row

/// How one computer stands for a project, for its copy row.
enum HubCopyReach: Equatable {
  /// Connected now.
  case live
  /// Online on the account; a tap connects it.
  case online
  /// The phone is connecting to it.
  case connecting
  /// The phone is copying the project onto it.
  case copying
  /// Offline. `lastSeen` is a relative time ("2 hours ago").
  case offline(lastSeen: String?)

  var tone: ADEKitTone {
    switch self {
    case .live: return .ok
    case .online, .connecting, .copying: return .accent
    case .offline: return .neutral
    }
  }
}

/// One computer and its copy of a project: the machine glyph, its name, a
/// status dot and a short status, then an action. The tile chip, the project
/// home, Start on, Location and Delete all use it, so a computer looks the
/// same on every screen.
struct HubCopyRow<Trailing: View>: View {
  let name: String
  let reach: HubCopyReach
  /// The second line after the status ("main copy", "copies the project
  /// first", a folder path).
  var detail: String? = nil
  var detailIsPath = false
  var symbol: String = "desktopcomputer"
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    HStack(spacing: 12) {
      ADESettingsIconTile(symbol: symbol, tint: .slate, size: 28)
        .opacity(isOffline ? 0.55 : 1)
      VStack(alignment: .leading, spacing: 3) {
        Text(name)
          .font(.system(size: 15))
          .foregroundStyle(isOffline ? ADEColor.textSecondary : ADEColor.textPrimary)
          .lineLimit(1)
        HStack(spacing: 6) {
          ADEKitDot(tone: reach.tone, size: 6)
          Text(statusText)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(detailIsPath ? .adeMono(11) : .system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(detailIsPath ? .middle : .tail)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      // A button keeps its label ("Wake", "Open"); the status line gives way.
      trailing()
        .fixedSize()
        .layoutPriority(2)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
    // The whole row takes a tap when it is a button's label.
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }

  private var isOffline: Bool {
    if case .offline = reach { return true }
    return false
  }

  private var statusText: String {
    switch reach {
    case .live: return "Connected"
    case .online: return "Online"
    case .connecting: return "Connecting…"
    case .copying: return "Copying…"
    case .offline(let lastSeen): return lastSeen.map { "Offline, last seen \($0)" } ?? "Offline"
    }
  }
}

extension HubCopyRow where Trailing == EmptyView {
  init(name: String, reach: HubCopyReach, detail: String? = nil, detailIsPath: Bool = false, symbol: String = "desktopcomputer") {
    self.init(name: name, reach: reach, detail: detail, detailIsPath: detailIsPath, symbol: symbol, trailing: { EmptyView() })
  }
}

/// How an account computer stands for this phone: live through a link the
/// phone holds, online on the account, or offline.
@MainActor
func hubCopyReach(_ machine: AccountMachine?, isLive: Bool, isConnecting: Bool = false) -> HubCopyReach {
  if isLive { return .live }
  if isConnecting { return .connecting }
  guard let machine else { return .offline(lastSeen: nil) }
  let lastSeen = machine.lastSeenAt.map { Date(timeIntervalSince1970: $0 / 1000) }
  let sleepStateAt = machine.sleepStateAt.map { Date(timeIntervalSince1970: $0 / 1000) }
  if syncMachineWakeNeed(online: machine.online, lastSeenAt: lastSeen, sleepState: machine.sleepState, sleepStateAt: sleepStateAt) == nil {
    return .online
  }
  return .offline(lastSeen: hubAccountRelativeTime(epochMs: machine.lastSeenAt))
}

