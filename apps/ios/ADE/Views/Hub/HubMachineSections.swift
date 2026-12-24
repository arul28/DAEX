import SwiftUI

// The Hub as ONE list of projects across every paired machine (no
// per-machine lists). A project that exists on several machines
// (same repository origin) is one card; its lanes and chats come from every
// machine, and a lane from a machine other than the focused one carries that
// machine's name. A chat opens through its own machine's roster connection; a
// project that lives only on another machine opens by focusing that machine.
// Machine state and "keep live" live in Settings > Machines
// (`SettingsMachineFleet.swift`), not here.

/// Where a Hub chat or lane from another machine really lives.
struct HubRemoteOwner: Codable, Equatable {
  let machineKey: String
  /// That machine's project (its own id and root).
  let project: MobileProjectSummary
  /// The lane with its id on that machine.
  let lane: RemoteRosterLane?
}

/// Where a Hub card opens.
enum HubCardOpen: Equatable {
  /// Focus that computer and open its own copy.
  case copy(HubRemoteOwner)
  /// The project's account view: its DAEX Cloud tabs, saved chats and kept
  /// lanes, with no computer.
  case accountProject(String)
  /// Nothing can open it; the Hub says why.
  case unavailable
}

/// A card whose picked copy is on a computer that left the account (a DAEX
/// Cloud computer deleted, by the person or the idle cleanup) never focuses
/// that computer: the switch to it fails with nothing on screen. It opens a
/// connected copy, else the project's account view, else any copy on a
/// computer still on the account; with none of those, nothing.
func hubCardOpenAvoidingGoneComputers(
  preferred: HubRemoteOwner,
  locations: [HubRemoteOwner],
  accountProjectId: String?,
  isGone: (String) -> Bool,
  isLive: (String) -> Bool
) -> HubCardOpen {
  guard isGone(preferred.machineKey) else { return .copy(preferred) }
  let onAccount = locations.filter { !isGone($0.machineKey) }
  if let live = onAccount.first(where: { isLive($0.machineKey) }) { return .copy(live) }
  if let accountProjectId { return .accountProject(accountProjectId) }
  if let copy = onAccount.first { return .copy(copy) }
  return .unavailable
}

/// When a Hub card lives on the focused machine and that machine is not
/// connected, prefer an already-live fleet copy of the same project rather
/// than opening into the offline focused machine. Prefers a non-cloud live
/// computer over a cloud computer and never wakes a sleeping cloud computer.
func hubFocusedCardLiveFailoverCopy(
  focusedConnected: Bool,
  focusedMachineKey: String?,
  locations: [HubRemoteOwner],
  isLive: (String) -> Bool,
  isCloud: (String) -> Bool = { _ in false }
) -> HubRemoteOwner? {
  guard !focusedConnected else { return nil }
  var fallbackCloud: HubRemoteOwner?
  for location in locations {
    guard location.machineKey != focusedMachineKey, isLive(location.machineKey) else { continue }
    if !isCloud(location.machineKey) { return location }
    if fallbackCloud == nil { fallbackCloud = location }
  }
  return fallbackCloud
}

struct HubFleetMerge: Equatable {
  /// Focused-machine project id -> its roster with the other machines' lanes
  /// and chats of the same repository added.
  var mergedRosters: [String: RemoteRosterProject] = [:]
  /// Projects no focused-machine project matches, as cards of their own.
  var extraProjects: [(summary: MobileProjectSummary, roster: RemoteRosterProject)] = []
  /// Chat id -> owner, for chats from other machines.
  var chatOwners: [String: HubRemoteOwner] = [:]
  /// Namespaced lane id -> owner, for lanes from other machines.
  var laneOwners: [String: HubRemoteOwner] = [:]
  /// Extra project card id -> the machine that opens it.
  var projectOwners: [String: HubRemoteOwner] = [:]
  /// Card id (a focused-machine project's id, or an extra card's id) -> every
  /// other machine that has this project, with its own id and root there. A
  /// change to the project (its icon) is sent to each.
  var projectLocations: [String: [HubRemoteOwner]] = [:]
  /// Card id -> the account project its folders are copies of, when the
  /// resolver knew one (`hubMergeFleetRosters(resolver:)`).
  var accountIdByCardId: [String: String] = [:]

  static func == (lhs: HubFleetMerge, rhs: HubFleetMerge) -> Bool {
    lhs.mergedRosters == rhs.mergedRosters
      && lhs.extraProjects.map(\.summary) == rhs.extraProjects.map(\.summary)
      && lhs.extraProjects.map(\.roster) == rhs.extraProjects.map(\.roster)
      && lhs.chatOwners == rhs.chatOwners
      && lhs.laneOwners == rhs.laneOwners
      && lhs.projectOwners == rhs.projectOwners
      && lhs.projectLocations == rhs.projectLocations
      && lhs.accountIdByCardId == rhs.accountIdByCardId
  }
}

/// Card id of a project that exists only on other machines.
func hubRemoteProjectCardId(machineKey: String, projectId: String) -> String {
  "fleet|\(machineKey)|\(projectId)"
}

/// Pure: fold the other machines' rosters into the focused machine's project
/// list. With a `resolver` (a signed-in account), folders that are copies of
/// one account project are one card, whatever their origin or folder name,
/// and two different account projects never merge. Otherwise, and for
/// folders the account does not know, checkouts on different machines match
/// by `fleetProjectsMatch`.
func hubMergeFleetRosters(
  focused: [(project: MobileProjectSummary, roster: RemoteRosterProject?)],
  machines: [MachineFleet.Machine],
  resolver: HubAccountResolver? = nil,
  focusedMachineKey: String? = nil
) -> HubFleetMerge {
  var merge = HubFleetMerge()
  var focusedByIdentity: [String: String] = [:]
  var focusedByFolder: [String: String] = [:]
  var focusedIdentityById: [String: String] = [:]
  var focusedByAccount: [String: String] = [:]
  for entry in focused {
    let identity = workRepoIdentity(owner: entry.project.repoOwner, name: entry.project.repoName)
      ?? workRepoIdentity(originUrl: entry.roster?.repoOriginUrl)
    if let accountId = resolver?.accountProjectId(
      fleetKey: focusedMachineKey,
      checkoutId: entry.project.id,
      gitHubIdentity: workRepoIdentity(owner: entry.project.repoOwner, name: entry.project.repoName)
        ?? hubGitHubRepoIdentity(originUrl: entry.roster?.repoOriginUrl),
      sentId: entry.project.accountProjectId ?? entry.roster?.accountProjectId
    ) {
      merge.accountIdByCardId[entry.project.id] = accountId
      if focusedByAccount[accountId] == nil { focusedByAccount[accountId] = entry.project.id }
    }
    if let identity {
      focusedIdentityById[entry.project.id] = identity
      if focusedByIdentity[identity] == nil { focusedByIdentity[identity] = entry.project.id }
    }
    if let folder = hubProjectFolderKey(entry.project.rootPath ?? entry.roster?.rootPath, displayName: entry.project.displayName),
       focusedByFolder[folder] == nil {
      focusedByFolder[folder] = entry.project.id
    }
  }
  let focusedRosterById = Dictionary(
    focused.map { ($0.project.id, $0.roster) },
    uniquingKeysWith: { first, _ in first }
  )
  var seenChatIds = Set(focused.flatMap { $0.roster?.chats.map(\.id) ?? [] })
  var extraIndexByKey: [String: Int] = [:]
  var extraAccountId: [Int: String] = [:]
  // Extra cards are recounted and re-sorted once at the end, not after every
  // machine adds to them: the sort is stable, so the order is the same.
  var extrasToRecount = Set<Int>()
  var focusedContributions: [String: [HubFocusedContribution]] = [:]
  var focusedOrder: [String] = []

  for machine in machines {
    for remote in machine.projects {
      let sliceEntry = hubMachineProjectSlice(machineKey: machine.machineKey, remote: remote)
      let slice = sliceEntry.slice
      let identity = slice.identity
      let ownerProject = slice.ownerProject
      // This machine's lanes and chats, namespaced and labelled.
      let lanes = slice.lanes
      for (laneId, owner) in slice.laneOwners {
        merge.laneOwners[laneId] = owner
      }
      // The chats no earlier roster listed; almost always all of them, and
      // then the slice's array is used as it is.
      // One pass that reads each chat once: a filter and a second indexed
      // pass cost a quarter more on a 15,000-chat fleet.
      var deduplicated = false
      var kept: [RemoteRosterChat] = []
      for (index, chat) in slice.chats.enumerated() {
        if seenChatIds.insert(chat.id).inserted {
          merge.chatOwners[chat.id] = slice.chatOwners[index]
          if deduplicated { kept.append(chat) }
        } else if !deduplicated {
          deduplicated = true
          kept = Array(slice.chats[..<index])
        }
      }
      let chats = deduplicated ? kept : slice.chats

      // One card per project, not one per machine.
      let folder = slice.folder
      let accountId = resolver?.accountProjectId(
        fleetKey: machine.machineKey,
        checkoutId: remote.projectId,
        gitHubIdentity: slice.gitHubIdentity,
        sentId: remote.accountProjectId
      )
      // Two folders the account knows as different projects never merge.
      func sameAccountProject(_ other: String?) -> Bool {
        guard let accountId, let other else { return true }
        return accountId == other
      }
      let matchedFocusedId = accountId.flatMap { focusedByAccount[$0] }
        ?? identity.flatMap { focusedByIdentity[$0] }.flatMap { focusedId in
          sameAccountProject(merge.accountIdByCardId[focusedId]) ? focusedId : nil
        }
        ?? folder.flatMap { focusedByFolder[$0] }.flatMap { focusedId in
          fleetProjectsMatch(
            identity: identity,
            folder: folder,
            otherIdentity: focusedIdentityById[focusedId],
            otherFolder: folder
          ) && sameAccountProject(merge.accountIdByCardId[focusedId]) ? focusedId : nil
        }
      let location = HubRemoteOwner(machineKey: machine.machineKey, project: ownerProject, lane: nil)
      if let focusedId = matchedFocusedId {
        // A focused card the account did not name takes this folder's project,
        // so a folder of another account project cannot join it later.
        if let accountId, merge.accountIdByCardId[focusedId] == nil {
          merge.accountIdByCardId[focusedId] = accountId
          if focusedByAccount[accountId] == nil { focusedByAccount[accountId] = focusedId }
        }
        merge.projectLocations[focusedId, default: []].append(location)
        // Folded into the card after the loop (`hubFocusedMergedRoster`).
        if focusedContributions[focusedId] == nil { focusedOrder.append(focusedId) }
        focusedContributions[focusedId, default: []].append(
          HubFocusedContribution(entry: sliceEntry, chats: chats, deduplicated: deduplicated)
        )
        continue
      }

      let key = identity.map { "repo:\($0)" }
        ?? folder.map { "folder:\($0)" }
        ?? hubRemoteProjectCardId(machineKey: machine.machineKey, projectId: remote.projectId)
      let accountKey = accountId.map { "account:\($0)" }
      let existingIndex = accountKey.flatMap { extraIndexByKey[$0] }
        ?? extraIndexByKey[key].flatMap { sameAccountProject(extraAccountId[$0]) ? $0 : nil }
      if let index = existingIndex {
        if let accountId, let accountKey, extraAccountId[index] == nil {
          extraAccountId[index] = accountId
          extraIndexByKey[accountKey] = index
          merge.accountIdByCardId[merge.extraProjects[index].summary.id] = accountId
        }
        if extraIndexByKey[key] == nil { extraIndexByKey[key] = index }
        merge.projectLocations[merge.extraProjects[index].summary.id, default: []].append(location)
        var roster = merge.extraProjects[index].roster
        let unloaded = roster.unloadedChatCount + remote.unloadedChatCount
        roster.lanes.append(contentsOf: lanes)
        roster.chats.append(contentsOf: chats)
        roster.chatTotal = unloaded > 0 ? roster.chats.count + unloaded : nil
        merge.extraProjects[index].roster = roster
        extrasToRecount.insert(index)
        continue
      }
      let cardId = hubRemoteProjectCardId(machineKey: machine.machineKey, projectId: remote.projectId)
      var summary = ownerProject
      summary.id = cardId
      var roster = remote
      roster.projectId = cardId
      roster.lanes = lanes
      roster.chats = chats
      roster.chatTotal = remote.unloadedChatCount > 0 ? chats.count + remote.unloadedChatCount : nil
      let newIndex = merge.extraProjects.count
      if extraIndexByKey[key] == nil { extraIndexByKey[key] = newIndex }
      if let accountId, let accountKey {
        extraIndexByKey[accountKey] = newIndex
        extraAccountId[newIndex] = accountId
        merge.accountIdByCardId[cardId] = accountId
      }
      merge.extraProjects.append((summary: summary, roster: roster))
      extrasToRecount.insert(newIndex)
      merge.projectOwners[cardId] = location
      merge.projectLocations[cardId, default: []].append(location)
    }
  }
  for focusedId in focusedOrder {
    merge.mergedRosters[focusedId] = hubFocusedMergedRoster(
      focusedId: focusedId,
      focused: focusedRosterById[focusedId].flatMap { $0 },
      contributions: focusedContributions[focusedId] ?? []
    )
  }
  for index in extrasToRecount {
    merge.extraProjects[index].roster = hubRecountedRoster(merge.extraProjects[index].roster)
  }
  return merge
}

/// One machine's project as `hubMergeFleetRosters` adds it: its lanes and
/// chats under that machine's namespaced lane ids, and who owns each.
private struct HubMachineProjectSlice {
  let identity: String?
  let gitHubIdentity: String?
  let folder: String?
  let ownerProject: MobileProjectSummary
  let lanes: [RemoteRosterLane]
  /// In roster order; a later duplicate lane id overwrites an earlier one.
  let laneOwners: [(String, HubRemoteOwner)]
  let chats: [RemoteRosterChat]
  /// Parallel to `chats`.
  let chatOwners: [HubRemoteOwner]
}

/// A class so a focused card's merge can tell an unchanged slice by identity.
private final class HubMachineProjectSliceEntry {
  let remote: RemoteRosterProject
  let slice: HubMachineProjectSlice

  init(remote: RemoteRosterProject, slice: HubMachineProjectSlice) {
    self.remote = remote
    self.slice = slice
  }
}

/// Each Hub rebuild merges every machine's every project, and a roster delta
/// changes one of them: the rest reuse their slice. Keyed by machine and
/// project id, checked against the project itself.
private let hubMachineProjectSlices = WorkKeyedLastValueMemo<RemoteRosterProject, HubMachineProjectSliceEntry>(
  capacity: 2_048
)

private func hubMachineProjectSlice(machineKey: String, remote: RemoteRosterProject) -> HubMachineProjectSliceEntry {
  hubMachineProjectSlices.value(id: "\(machineKey)\u{1F}\(remote.projectId)", key: remote) {
    makeHubMachineProjectSlice(machineKey: machineKey, remote: remote)
  }
}

private func makeHubMachineProjectSlice(machineKey: String, remote: RemoteRosterProject) -> HubMachineProjectSliceEntry {
  let ownerProject = remote.asRemoteMachineProjectSummary
  var lanes: [RemoteRosterLane] = []
  var laneOwners: [(String, HubRemoteOwner)] = []
  var namespacedLaneIds: [String: String] = [:]
  for lane in remote.lanes {
    var copy = lane
    copy.id = workRemoteLaneId(machineKey: machineKey, laneId: lane.id)
    namespacedLaneIds[lane.id] = copy.id
    if copy.laneType == "primary" { copy.laneType = "worktree" }
    lanes.append(copy)
    laneOwners.append((copy.id, HubRemoteOwner(machineKey: machineKey, project: ownerProject, lane: lane)))
  }
  let laneById = Dictionary(remote.lanes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var chats: [RemoteRosterChat] = []
  var chatOwners: [HubRemoteOwner] = []
  chats.reserveCapacity(remote.chats.count)
  chatOwners.reserveCapacity(remote.chats.count)
  for chat in remote.chats {
    var copy = chat
    copy.laneId = namespacedLaneIds[chat.laneId] ?? workRemoteLaneId(machineKey: machineKey, laneId: chat.laneId)
    chats.append(copy)
    chatOwners.append(HubRemoteOwner(machineKey: machineKey, project: ownerProject, lane: laneById[chat.laneId]))
  }
  let slice = HubMachineProjectSlice(
    identity: workRepoIdentity(originUrl: remote.repoOriginUrl),
    gitHubIdentity: hubGitHubRepoIdentity(originUrl: remote.repoOriginUrl),
    folder: hubProjectFolderKey(remote.rootPath, displayName: remote.displayName),
    ownerProject: ownerProject,
    lanes: lanes,
    laneOwners: laneOwners,
    chats: chats,
    chatOwners: chatOwners
  )
  return HubMachineProjectSliceEntry(remote: remote, slice: slice)
}

/// One other machine's copy folded into a focused card, in merge order.
private struct HubFocusedContribution {
  let entry: HubMachineProjectSliceEntry
  /// The slice's chats less those an earlier roster listed.
  let chats: [RemoteRosterChat]
  let deduplicated: Bool
}

/// What a focused card's merged roster is made from. Slices compare by
/// identity; the key holds them, so an address cannot be reused meanwhile.
private struct HubFocusedMergeKey: Equatable {
  let focused: RemoteRosterProject?
  let parts: [HubMachineProjectSliceEntry]

  static func == (lhs: HubFocusedMergeKey, rhs: HubFocusedMergeKey) -> Bool {
    lhs.focused == rhs.focused
      && lhs.parts.count == rhs.parts.count
      && zip(lhs.parts, rhs.parts).allSatisfy { $0 === $1 }
  }
}

/// The last merged roster per focused card. A delta changes one machine's one
/// project; every other card's inputs are the same slices, and reusing its
/// roster also keeps its arrays, so the card memo compares it at once.
private let hubFocusedMerges = WorkKeyedLastValueMemo<HubFocusedMergeKey, HubClockBoundValue<RemoteRosterProject>>(
  capacity: 512
)

/// A focused card's roster with the other machines' copies added, recounted.
private func hubFocusedMergedRoster(
  focusedId: String,
  focused: RemoteRosterProject?,
  contributions: [HubFocusedContribution]
) -> RemoteRosterProject {
  func make() -> RemoteRosterProject {
    makeHubFocusedMergedRoster(focusedId: focusedId, focused: focused, contributions: contributions)
  }
  // A chat another roster already listed was dropped from a part: which ones
  // depends on more than these parts, so that card is not memoized.
  guard !contributions.contains(where: \.deduplicated) else { return make() }
  let key = HubFocusedMergeKey(focused: focused, parts: contributions.map(\.entry))
  // `runningCount` leaves out snoozed chats, so it also lapses with the clock.
  let now = Date()
  return hubFocusedMerges.value(id: focusedId, key: key, isFresh: { $0.isFresh(at: now) }) {
    let roster = make()
    return HubClockBoundValue(value: roster, chats: roster.chats, now: now)
  }.value
}

private func makeHubFocusedMergedRoster(
  focusedId: String,
  focused: RemoteRosterProject?,
  contributions: [HubFocusedContribution]
) -> RemoteRosterProject {
  var target = focused ?? RemoteRosterProject(
    projectId: focusedId,
    rootPath: nil,
    displayName: contributions.first?.entry.remote.displayName ?? "",
    iconDataUrl: nil,
    lastOpenedAt: nil,
    booted: false,
    runningCount: 0,
    attentionCount: 0,
    lanes: [],
    chats: []
  )
  for contribution in contributions {
    // Chats a paged roster has not loaded yet, from either side.
    let unloaded = target.unloadedChatCount + contribution.entry.remote.unloadedChatCount
    target.lanes.append(contentsOf: contribution.entry.slice.lanes)
    target.chats.append(contentsOf: contribution.chats)
    target.chatTotal = unloaded > 0 ? target.chats.count + unloaded : nil
  }
  return hubRecountedRoster(target)
}

private func hubRecountedRoster(_ roster: RemoteRosterProject) -> RemoteRosterProject {
  var copy = roster
  copy.runningCount = copy.chats.filter(\.countsTowardRunning).count
  copy.attentionCount = copy.chats.filter(\.needsAttention).count
  copy.chats.sort { ($0.lastActivityAt ?? "") > ($1.lastActivityAt ?? "") }
  return copy
}

/// A project's folder name, lowercased: the fallback match between machines
/// when no repository origin is known.
func hubProjectFolderKey(_ rootPath: String?, displayName: String?) -> String? {
  if let rootPath = rootPath?.trimmingCharacters(in: .whitespacesAndNewlines), !rootPath.isEmpty {
    let normalized = rootPath.replacingOccurrences(of: "\\", with: "/")
    if let last = normalized.split(separator: "/").last, !last.isEmpty {
      return String(last).lowercased()
    }
  }
  guard let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
  return name.lowercased()
}

/// Pure: a machine roster with the phone's local cache of the active project
/// laid over it (its lanes and chats added or merged), recounted.
func hubMergedRoster(remote: RemoteRosterProject, local: RemoteRosterProject) -> RemoteRosterProject {
  var merged = remote

  var laneIds = Set(merged.lanes.map(\.id))
  for lane in local.lanes where laneIds.insert(lane.id).inserted {
    merged.lanes.append(lane)
  }

  var chatIndexById = Dictionary(uniqueKeysWithValues: merged.chats.enumerated().map { ($0.element.id, $0.offset) })
  for localChat in local.chats {
    if let index = chatIndexById[localChat.id] {
      merged.chats[index] = merged.chats[index].merging(local: localChat)
    } else {
      chatIndexById[localChat.id] = merged.chats.count
      merged.chats.append(localChat)
    }
  }

  merged.booted = remote.booted || local.booted
  merged.runningCount = merged.chats.filter(\.countsTowardRunning).count
  merged.attentionCount = merged.chats.filter(\.needsAttention).count
  merged.chats.sort { ($0.lastActivityAt ?? "") > ($1.lastActivityAt ?? "") }
  return merged.excludingIdentityChats()
}

/// Sends a picked icon to every machine a project is on, each with its own
/// project id and root (a project on several machines shows the same icon on
/// all of them). Answers one line per machine that did not change: offline,
/// too old, or an error. The others still change.
@MainActor
func hubSendProjectIcon(
  _ project: MobileProjectSummary,
  png: Data,
  onFocused: Bool,
  locations: [HubRemoteOwner],
  sync: SyncService,
  fleet: MachineFleet
) async -> [String] {
  var failures: [String] = []
  if onFocused {
    do {
      try await sync.setProjectIcon(project, png: png)
    } catch {
      failures.append("\(sync.focusedMachineDisplayName): \(error.localizedDescription)")
    }
  }
  for location in locations {
    let name = fleet.machine(for: location.machineKey)?.name ?? "Another computer"
    guard let connection = fleet.connection(for: location.machineKey),
          connection.presentedLink.showsLive, connection.supportsProjectIcon else {
      failures.append("\(name): can’t reach it, or its \(Brand.name) is too old")
      continue
    }
    do {
      try await connection.setProjectIcon(projectId: location.project.id, rootPath: location.project.rootPath, png: png)
    } catch {
      failures.append("\(name): \(error.localizedDescription)")
    }
  }
  return failures
}

/// A roster with its chats and lanes taken out: the project card stays.
func hubRosterWithoutWork(_ roster: RemoteRosterProject) -> RemoteRosterProject {
  var copy = roster
  copy.chats = []
  copy.lanes = []
  copy.chatTotal = nil
  copy.runningCount = 0
  copy.attentionCount = 0
  return copy
}

/// A machine as the Hub merges it: one whose rows do not show
/// (`MachineRowState.off`) keeps its project cards, without chats or lanes.
func hubMachineWithListedWork(_ machine: MachineFleet.Machine) -> MachineFleet.Machine {
  guard machine.rowState == .off else { return machine }
  var copy = machine
  copy.projects = machine.projects.map(hubRosterWithoutWork)
  return copy
}

// MARK: - Agents of a computer that does not answer

/// The other computers whose agents the wide Hub shows dimmed, by machine key.
func hubAwayMachines(_ machines: [MachineFleet.Machine]) -> [String: WorkAwayMachine] {
  var away: [String: WorkAwayMachine] = [:]
  for machine in machines where machine.rowState != .off {
    if let gone = WorkAwayMachine(machine) { away[machine.machineKey] = gone }
  }
  return away
}

private struct HubAwayMachinesKey: EnvironmentKey {
  static let defaultValue: [String: WorkAwayMachine] = [:]
}

extension EnvironmentValues {
  /// `hubAwayMachines`, for the wide Hub's agent list.
  var hubAwayMachines: [String: WorkAwayMachine] {
    get { self[HubAwayMachinesKey.self] }
    set { self[HubAwayMachinesKey.self] = newValue }
  }
}

/// How the agent list draws the rows of those computers, by row id, as Work
/// draws them. The note stands on the first row of each.
func hubAgentRowComputers(_ items: [DuoNeedsYouItem], away: [String: WorkAwayMachine]) -> [String: WorkRowComputer] {
  guard !away.isEmpty else { return [:] }
  var noted = Set<String>()
  var rows: [String: WorkRowComputer] = [:]
  for item in items {
    guard let machineKey = workParseRemoteLaneId(item.row.chat.laneId)?.machineKey,
          let machine = away[machineKey] else { continue }
    let isFirst = noted.insert(machineKey).inserted
    rows[item.id] = WorkRowComputer(
      isAway: true, blockedLine: machine.blockedLine, note: isFirst ? machine.note : nil, hint: machine.hint
    )
  }
  return rows
}
