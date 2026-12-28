import SwiftUI

// The hub composer's destinations on machines other than the workspace owner one: which
// machines offer projects, and the one flat project list the picker shows. A
// computer is only ever a choice of where to start, never a group of projects.

extension MachineFleet {
  /// Live machines other than the workspace owner that have projects to offer.
  var composerDestinationMachines: [Machine] {
    machines.filter { $0.state == .live && !$0.projects.isEmpty }
  }
}

// MARK: - A new project from the first message

/// The destination of an account with no projects: the first message makes a
/// private project and starts on DAEX Cloud. Stands in for a project id.
let hubNewProjectId = "hub:new-project"
let hubNewProjectTitle = "New project"

private let hubProjectNameStopWords: Set<String> = [
  "a", "an", "and", "app", "application", "build", "can", "code", "create", "for",
  "from", "help", "i", "in", "into", "is", "it", "let", "lets", "make", "me", "my",
  "new", "of", "on", "or", "please", "project", "simple", "small", "some", "start",
  "that", "the", "this", "to", "want", "we", "with", "would", "you",
]

/// Pure: a short project name from the first message, by the desktop's rule
/// (`fallbackProjectNameFromPrompt`): up to four words that say something.
func hubProjectName(fromPrompt prompt: String) -> String {
  var text = WorkAttachmentTokenGrammar.stripTokens(in: prompt)
  for pattern in [#"```[\s\S]*?```"#, #"(?i)https?://\S+"#, #"[^A-Za-z0-9\s-]"#] {
    text = text.replacingOccurrences(of: pattern, with: " ", options: .regularExpression)
  }
  let words = text.lowercased()
    .split(whereSeparator: \.isWhitespace)
    .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "-")) }
    .filter { $0.count >= 2 && $0.contains(where: \.isLetter) }
  let meaningful = words.filter { !hubProjectNameStopWords.contains($0) }
  let slug = (meaningful.count >= 2 ? meaningful : words).prefix(4).joined(separator: "-")
    .replacingOccurrences(of: #"-{2,}"#, with: "-", options: .regularExpression)
    .prefix(48)
    .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
  return ["", "untitled", "project", "new-project"].contains(slug) ? hubNewProjectTitle : slug
}

// MARK: - Project first, then the computer

/// One copy of a project the composer can send to: the workspace owner's catalog
/// row, or the roster row of another live computer.
struct HubComposerCopy: Equatable, Identifiable {
  /// Nil for the workspace owner.
  let machineKey: String?
  let machineName: String
  /// The account machine key, when the account lists the computer.
  let accountMachineKey: String?
  let project: MobileProjectSummary
  /// On an ADE Cloud lane computer: every one of them is the one ADE Cloud.
  var isCloud = false

  /// One computer can hold two folders of a project, and two computers can
  /// share a name: the folder on its computer is the identity.
  var id: String { "\(machineKey ?? "")|\(project.id)" }
}

/// One row of the composer's project list: an account project once, with
/// each live copy, or a folder that is not on the account (also once, with
/// its copy on each computer).
struct HubComposerProjectEntry: Identifiable, Equatable {
  let id: String
  let accountProjectId: String?
  let name: String
  let iconDataUrl: String?
  var copies: [HubComposerCopy]
}

/// Pure: one entry per account project (named by the account) and one per
/// folder that is not on the account, all by name. Copies of a loose folder
/// on other computers match as on the Hub: by repository, else by folder
/// name. Copies keep their order (the workspace owner first).
func hubComposerProjectEntries(_ copies: [(copy: HubComposerCopy, accountProject: AccountProject?)]) -> [HubComposerProjectEntry] {
  var entries: [HubComposerProjectEntry] = []
  var indexByAccountId: [String: Int] = [:]
  var indexByFolderKey: [String: Int] = [:]
  for (copy, accountProject) in copies {
    if let accountProject {
      if let index = indexByAccountId[accountProject.id] {
        entries[index].copies.append(copy)
      } else {
        indexByAccountId[accountProject.id] = entries.count
        entries.append(HubComposerProjectEntry(
          id: accountProject.id,
          accountProjectId: accountProject.id,
          name: accountProject.shownName,
          iconDataUrl: accountProject.shownIcon(copy.project.iconDataUrl),
          copies: [copy]
        ))
      }
    } else {
      let key = workRepoIdentity(owner: copy.project.repoOwner, name: copy.project.repoName).map { "repo:\($0)" }
        ?? hubProjectFolderKey(copy.project.rootPath, displayName: copy.project.displayName).map { "folder:\($0)" }
      // Two folders on one computer are two projects.
      if let key, let index = indexByFolderKey[key],
         !entries[index].copies.contains(where: { $0.machineKey == copy.machineKey }) {
        entries[index].copies.append(copy)
        continue
      }
      if let key, indexByFolderKey[key] == nil { indexByFolderKey[key] = entries.count }
      entries.append(HubComposerProjectEntry(
        id: "local|\(copy.machineKey ?? "")|\(copy.project.id)",
        accountProjectId: nil,
        name: copy.project.displayName,
        iconDataUrl: copy.project.iconDataUrl,
        copies: [copy]
      ))
    }
  }
  return entries.enumerated().sorted { lhs, rhs in
    let order = lhs.element.name.localizedCaseInsensitiveCompare(rhs.element.name)
    return order == .orderedSame ? lhs.offset < rhs.offset : order == .orderedAscending
  }.map(\.element)
}

/// Pure: the copy a pick of `entry` starts on, in the Start-on order
/// (`resolveStartOn`): the computer this phone used last for the project,
/// else a main copy ordered by computer name. On one computer its main copy
/// (`mainCopies`, one per computer) wins over its other folders.
func hubComposerDefaultCopy(
  _ entry: HubComposerProjectEntry,
  lastAccountMachineKey: String?,
  mainCopies: [AccountProjectCopy] = []
) -> HubComposerCopy? {
  func isMain(_ copy: HubComposerCopy) -> Bool {
    mainCopies.contains { $0.machineKey == copy.accountMachineKey && $0.checkoutId == copy.project.id }
  }
  if let lastAccountMachineKey {
    let onLast = entry.copies.filter { $0.accountMachineKey == lastAccountMachineKey }
    if let copy = onLast.first(where: isMain) ?? onLast.first { return copy }
  }
  let personal = entry.copies.filter { !$0.isCloud }
  let available = personal.isEmpty ? entry.copies : personal
  return available.filter(isMain).min(by: hubCopyPrecedes) ?? available.min(by: hubCopyPrecedes)
}

private func hubCopyPrecedes(_ lhs: HubComposerCopy, _ rhs: HubComposerCopy) -> Bool {
  let order = lhs.machineName.localizedCaseInsensitiveCompare(rhs.machineName)
  if order != .orderedSame { return order == .orderedAscending }
  let left = lhs.accountMachineKey ?? lhs.machineKey ?? ""
  let right = rhs.accountMachineKey ?? rhs.machineKey ?? ""
  return left == right ? lhs.project.id < rhs.project.id : left < right
}

/// Pure: the destinations a project offers, one per computer, with every
/// ADE Cloud lane computer folded into one ADE Cloud (the picked one when one
/// is, else the first). List personal computers by name.
func hubComposerDestinationCopies(
  _ copies: [HubComposerCopy],
  isPicked: (HubComposerCopy) -> Bool
) -> [HubComposerCopy] {
  let cloud = copies.filter(\.isCloud)
  var others = copies.filter { !$0.isCloud }.sorted(by: hubCopyPrecedes)
  if let representative = cloud.first(where: isPicked) ?? cloud.first {
    others.append(representative)
  }
  return others
}

/// Pure: the folder of a copy whose computer offers another folder of the same
/// project ("ADE", else "Projects/ADE": the shortest path ending the others do
/// not share). Nil while the computer's name is enough.
func hubComposerFolderLabel(_ copy: HubComposerCopy, among copies: [HubComposerCopy]) -> String? {
  func pathParts(_ copy: HubComposerCopy) -> [String]? {
    let parts = (copy.project.rootPath ?? "").split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
    return parts.isEmpty ? nil : parts
  }
  let others = copies.filter { $0.id != copy.id && $0.machineName == copy.machineName }
  guard !others.isEmpty, let parts = pathParts(copy) else { return nil }
  let otherParts = others.compactMap(pathParts)
  var count = 1
  while count < parts.count,
        otherParts.contains(where: { Array($0.suffix(count)) == Array(parts.suffix(count)) }) {
    count += 1
  }
  return parts.suffix(count).joined(separator: "/")
}

// MARK: - The project list of the Hub's composer and Work's new chat

/// The account's projects that DAEX Cloud can run: a project kept only on a
/// computer has no code there.
@MainActor
func hubComposerCloudProjects(_ store: AccountProjectStore) -> [AccountProject] {
  store.liveProjects.filter { $0.storageKind != "local" }
}

/// Every project a new chat can start in: each account project once with its
/// live copies (the workspace owner's and every live computer's), and each folder
/// that is not on the account. With no account list (signed out, an older
/// server), every folder is its own project.
@MainActor
func hubComposerEntries(
  syncService: SyncService,
  fleet: MachineFleet,
  isPicked: (HubComposerCopy) -> Bool
) -> [HubComposerProjectEntry] {
  let resolver = syncService.accountProjectResolver()
  let account = AccountService.shared
  let liveById = Dictionary(
    AccountProjectStore.shared.liveProjects.map { ($0.id, $0) },
    uniquingKeysWith: { first, _ in first }
  )
  var copies: [(copy: HubComposerCopy, accountProject: AccountProject?)] = []
  func add(_ copy: HubComposerCopy) {
    let id = resolver.flatMap { syncService.accountProjectId(forCheckout: copy.project, onMachine: copy.machineKey, resolver: $0) }
    // A folder of a project removed from DAEX: the Hub hides its card, so
    // the picker does not offer it either (`removedFromAccount`).
    if let id, resolver?.removedIds.contains(id) == true { return }
    // Nor a throwaway folder in a temp location, by the Hub's rule.
    if resolver != nil, id == nil, hubIsSystemTempPath(copy.project.rootPath), !isPicked(copy) { return }
    copies.append((copy, id.flatMap { liveById[$0] }))
  }
  let workspaceOwnerName = syncService.workspaceMachineDisplayName
  let workspaceAccountKey = account.machine(forFleetKey: syncService.workspaceMachineKey)?.machineKey
  let workspaceIsCloud = syncService.isCloudFleetKey(syncService.workspaceMachineKey)
  // Include only live destinations.
  for project in syncService.presentedLink.showsLive ? syncService.projects : [] {
    add(HubComposerCopy(
      machineKey: nil, machineName: workspaceOwnerName, accountMachineKey: workspaceAccountKey,
      project: project, isCloud: workspaceIsCloud
    ))
  }
  for machine in fleet.composerDestinationMachines {
    let accountKey = account.machine(forFleetKey: machine.machineKey)?.machineKey
    let isCloud = syncService.isCloudFleetKey(machine.machineKey)
    for rosterProject in machine.projects {
      add(HubComposerCopy(
        machineKey: machine.machineKey,
        machineName: isCloud ? ADECloudMachine.name : machine.name,
        accountMachineKey: accountKey,
        project: rosterProject.asRemoteMachineProjectSummary,
        isCloud: isCloud
      ))
    }
  }
  // DAEX Cloud is in every "Run on" list: each project the account holds the
  // code of can start there, linked computer or not.
  if resolver != nil, account.showsSignedIn {
    for project in hubComposerCloudProjects(AccountProjectStore.shared) {
      copies.append((HubComposerCopy(
        machineKey: ADECloudMachine.id,
        machineName: ADECloudMachine.name,
        accountMachineKey: nil,
        project: hubAccountCloudSummary(project),
        isCloud: true
      ), project))
    }
  }
  return hubComposerProjectEntries(copies)
}

/// The copy a pick of `entry` starts on (`hubComposerDefaultCopy`), with what
/// this phone and the account remember of the project.
@MainActor
func hubComposerDefaultCopy(_ entry: HubComposerProjectEntry) -> HubComposerCopy? {
  let last = entry.accountProjectId.flatMap { StartOnMemory.lastMachine(for: $0) }
  let mains = entry.accountProjectId.flatMap { id in
    AccountProjectStore.shared.liveProjects.first { $0.id == id }?.copies.filter(\.isMain)
  } ?? []
  return hubComposerDefaultCopy(entry, lastAccountMachineKey: last, mainCopies: mains)
}

/// The account project as the composer's project row for its DAEX Cloud copy.
func hubAccountCloudSummary(_ project: AccountProject) -> MobileProjectSummary {
  var summary = MobileProjectSummary(
    id: project.id,
    displayName: project.shownName,
    repoOwner: project.isGitHub ? project.owner : nil,
    repoName: project.isGitHub ? project.name : nil,
    defaultBaseRef: project.defaultBranch,
    iconDataUrl: project.iconDataUrl,
    laneCount: 0,
    isAvailable: true,
    isCached: false
  )
  summary.accountProjectId = project.id
  return summary
}

/// Plain lane id for a peer-machine command scoped by a fleet-marked project id.
/// `routeOrStripFleetTarget` tags `lanes.create` replies with `fleet|<machine>|`,
/// which would otherwise route follow-up calls through `remoteReposForActiveProject()`.
func hubComposerPlainLaneId(_ laneId: String) -> String {
  workParseRemoteLaneId(laneId)?.laneId ?? laneId
}

/// Resolves a picked project on a peer machine by id first, then normalized root path
/// (a reconnect or catalog refresh can re-key the same checkout).
func hubComposerMatchingRemoteProject(
  in projects: [RemoteRosterProject],
  projectId: String,
  normalizedRootPath: String?
) -> RemoteRosterProject? {
  if let exact = projects.first(where: { $0.projectId == projectId }) {
    return exact
  }
  guard let normalizedRootPath else { return nil }
  return projects.first { syncNormalizedProjectRootScope($0.rootPath) == normalizedRootPath }
}

/// Plain project id stripped of any fleet machine marker (`fleet\u{1}<machine>\u{1}<projectId>`).
func hubComposerPlainProjectId(_ projectId: String) -> String {
  syncFleetParseMarkedProjectId(projectId)?.projectId ?? projectId
}

/// Tags lanes of a peer checkout with both machine key and checkout project id
/// for the import browser so lane buckets and selections stay unambiguous.
func hubComposerTaggedPeerLanes(_ lanes: [LaneSummary], in repo: WorkRemoteMachineRepo) -> [LaneSummary] {
  let checkoutProjectId = hubComposerPlainProjectId(repo.projectId)
  return lanes.map { lane in
    var tagged = lane
    let plainId = hubComposerPlainLaneId(lane.id)
    if !plainId.isEmpty {
      tagged.id = workRemoteLaneId(
        machineKey: repo.machineKey,
        laneId: plainId,
        checkoutProjectId: checkoutProjectId
      )
    }
    return tagged
  }
}
