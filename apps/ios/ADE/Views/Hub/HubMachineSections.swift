import SwiftUI

// The Hub as ONE list of projects across every paired machine (no
// per-machine lists). A project that exists on several machines
// (same repository origin) is one card; its lanes and chats come from every
// machine, and a lane from a machine other than the workspace owner carries that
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

/// When a Hub card lives on the workspace owner and that machine is not
/// connected, prefer an already-live fleet copy of the same project rather
/// than opening into the offline workspace owner. Prefers a non-cloud live
/// computer over a cloud computer and never wakes a sleeping cloud computer.
func hubWorkspaceCardLiveFailoverCopy(
  workspaceConnected: Bool,
  workspaceMachineKey: String?,
  locations: [HubRemoteOwner],
  isLive: (String) -> Bool,
  isCloud: (String) -> Bool = { _ in false }
) -> HubRemoteOwner? {
  guard !workspaceConnected else { return nil }
  var fallbackCloud: HubRemoteOwner?
  for location in locations {
    guard location.machineKey != workspaceMachineKey, isLive(location.machineKey) else { continue }
    if !isCloud(location.machineKey) { return location }
    if fallbackCloud == nil { fallbackCloud = location }
  }
  return fallbackCloud
}

struct HubFleetMerge: Equatable {
  /// Open checkout project id -> its roster with the other machines' lanes
  /// and chats of the same repository added.
  var mergedRosters: [String: RemoteRosterProject] = [:]
  /// Projects no open-checkout project matches, as cards of their own.
  var extraProjects: [(summary: MobileProjectSummary, roster: RemoteRosterProject)] = []
  /// Chat id -> owner, for chats from other machines.
  var chatOwners: [String: HubRemoteOwner] = [:]
  /// Namespaced lane id -> owner, for lanes from other machines.
  var laneOwners: [String: HubRemoteOwner] = [:]
  /// Extra project card id -> the machine that opens it.
  var projectOwners: [String: HubRemoteOwner] = [:]
  /// Card id (an open-checkout project's id, or an extra card's id) -> every
  /// other machine that has this project, with its own id and root there. A
  /// change to the project (its icon) is sent to each.
  var projectLocations: [String: [HubRemoteOwner]] = [:]
  /// Card id -> the account project its folders are copies of, when the
  /// resolver knew one (`hubMergeFleetRosters(resolver:)`).
  var accountIdByCardId: [String: String] = [:]

  static func == (lhs: HubFleetMerge, rhs: HubFleetMerge) -> Bool {
    lhs.accountIdByCardId == rhs.accountIdByCardId
      && lhs.projectOwners == rhs.projectOwners
      && lhs.projectLocations == rhs.projectLocations
      && lhs.mergedRosters == rhs.mergedRosters
      && lhs.extraProjects.count == rhs.extraProjects.count
      && zip(lhs.extraProjects, rhs.extraProjects).allSatisfy { $0.summary == $1.summary && $0.roster == $1.roster }
      && lhs.laneOwners == rhs.laneOwners
      && lhs.chatOwners == rhs.chatOwners
  }
}

/// Card id of a project that exists only on other machines.
func hubRemoteProjectCardId(machineKey: String, projectId: String) -> String {
  "fleet|\(machineKey)|\(projectId)"
}

/// Pure: fold the other machines' rosters into the workspace owner's project
/// list. With a `resolver` (a signed-in account), folders that are copies of
/// one account project are one card, whatever their origin or folder name,
/// and two different account projects never merge. Otherwise, and for
/// folders the account does not know, checkouts on different machines match
/// by `fleetProjectsMatch`.
func hubMergeFleetRosters(
  projectLink: [(project: MobileProjectSummary, roster: RemoteRosterProject?)],
  machines: [MachineFleet.Machine],
  resolver: HubAccountResolver? = nil,
  workspaceMachineKey: String? = nil
) -> HubFleetMerge {
  let now = Date()
  let resolverSignature = resolver.map {
    HubAccountResolverSignature(resolver: $0, workspaceMachineKey: workspaceMachineKey, machines: machines)
  }
  let cacheGeneration: UInt64
  switch HubFleetMergeCache.shared.tryReuseOrPatch(
    projectLink: projectLink,
    machines: machines,
    workspaceMachineKey: workspaceMachineKey,
    resolverSignature: resolverSignature,
    now: now
  ) {
  case .hit(let incremental):
    return incremental
  case .miss(let generation):
    cacheGeneration = generation
  }

  var merge = HubFleetMerge()
  var workspaceByIdentity: [String: String] = [:]
  var workspaceByFolder: [String: String] = [:]
  var workspaceIdentityById: [String: String] = [:]
  var workspaceByAccount: [String: String] = [:]
  workspaceByIdentity.reserveCapacity(projectLink.count)
  workspaceByFolder.reserveCapacity(projectLink.count)
  workspaceIdentityById.reserveCapacity(projectLink.count)
  if resolver != nil { workspaceByAccount.reserveCapacity(projectLink.count) }

  var workspaceRosterById: [String: RemoteRosterProject?] = [:]
  workspaceRosterById.reserveCapacity(projectLink.count)
  var workspaceChatTotal = 0
  for entry in projectLink {
    if workspaceRosterById[entry.project.id] == nil {
      workspaceRosterById[entry.project.id] = entry.roster
    }
    workspaceChatTotal += entry.roster?.chats.count ?? 0
    let identity = workRepoIdentity(owner: entry.project.repoOwner, name: entry.project.repoName)
      ?? workRepoIdentity(originUrl: entry.roster?.repoOriginUrl)
    if let accountId = resolver?.accountProjectId(
      fleetKey: workspaceMachineKey,
      checkoutId: entry.project.id,
      repoIdentity: workRepoIdentity(owner: entry.project.repoOwner, name: entry.project.repoName)
        ?? hubRepoIdentity(originUrl: entry.roster?.repoOriginUrl),
      sentId: entry.project.accountProjectId ?? entry.roster?.accountProjectId
    ) {
      merge.accountIdByCardId[entry.project.id] = accountId
      if workspaceByAccount[accountId] == nil { workspaceByAccount[accountId] = entry.project.id }
    }
    if let identity {
      workspaceIdentityById[entry.project.id] = identity
      if workspaceByIdentity[identity] == nil { workspaceByIdentity[identity] = entry.project.id }
    }
    if let folder = hubProjectFolderKey(entry.project.rootPath ?? entry.roster?.rootPath, displayName: entry.project.displayName),
       workspaceByFolder[folder] == nil {
      workspaceByFolder[folder] = entry.project.id
    }
  }

  var remoteChatTotal = 0
  var remoteLaneTotal = 0
  for machine in machines {
    for projectIndex in machine.projects.indices {
      remoteChatTotal += machine.projects[projectIndex].chats.count
      remoteLaneTotal += machine.projects[projectIndex].lanes.count
    }
  }
  var seenChatIds = Set<String>()
  seenChatIds.reserveCapacity(workspaceChatTotal + remoteChatTotal)
  for entry in projectLink {
    if let chats = entry.roster?.chats {
      for index in chats.indices { seenChatIds.insert(chats[index].id) }
    }
  }
  merge.chatOwners.reserveCapacity(remoteChatTotal)
  merge.laneOwners.reserveCapacity(remoteLaneTotal)
  merge.mergedRosters.reserveCapacity(projectLink.count)
  merge.projectLocations.reserveCapacity(projectLink.count)

  var extraIndexByKey: [String: Int] = [:]
  var extraAccountId: [Int: String] = [:]
  // Extra cards are recounted and re-sorted once at the end, not after every
  // machine adds to them: the sort is stable, so the order is the same.
  var extrasToRecount = Set<Int>()
  var workspaceContributions: [String: [HubWorkspaceContribution]] = [:]
  workspaceContributions.reserveCapacity(projectLink.count)
  var workspaceOrder: [String] = []
  workspaceOrder.reserveCapacity(projectLink.count)
  var remoteTargets: [[HubRemoteProjectTarget]] = []
  remoteTargets.reserveCapacity(machines.count)
  var extraParts: [[HubExtraContribution]] = []

  for machine in machines {
    var machineTargets: [HubRemoteProjectTarget] = []
    machineTargets.reserveCapacity(machine.projects.count)
    for projectIndex in machine.projects.indices {
      let remote = machine.projects[projectIndex]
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
      for index in slice.chats.indices {
        let chatId = slice.chats[index].id
        if seenChatIds.insert(chatId).inserted {
          merge.chatOwners[chatId] = slice.chatOwners[index]
          if deduplicated { kept.append(slice.chats[index]) }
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
        repoIdentity: slice.repoIdentity,
        sentId: remote.accountProjectId
      )
      // Two folders the account knows as different projects never merge.
      func sameAccountProject(_ other: String?) -> Bool {
        guard let accountId, let other else { return true }
        return accountId == other
      }
      let matchedWorkspaceId = accountId.flatMap { workspaceByAccount[$0] }
        ?? identity.flatMap { workspaceByIdentity[$0] }.flatMap { workspaceCardId in
          sameAccountProject(merge.accountIdByCardId[workspaceCardId]) ? workspaceCardId : nil
        }
        ?? folder.flatMap { workspaceByFolder[$0] }.flatMap { workspaceCardId in
          fleetProjectsMatch(
            identity: identity,
            folder: folder,
            otherIdentity: workspaceIdentityById[workspaceCardId],
            otherFolder: folder
          ) && sameAccountProject(merge.accountIdByCardId[workspaceCardId]) ? workspaceCardId : nil
        }
      let location = HubRemoteOwner(machineKey: machine.machineKey, project: ownerProject, lane: nil)
      if let workspaceCardId = matchedWorkspaceId {
        // A workspace card the account did not name takes this folder's project,
        // so a folder of another account project cannot join it later.
        if let accountId, merge.accountIdByCardId[workspaceCardId] == nil {
          merge.accountIdByCardId[workspaceCardId] = accountId
          if workspaceByAccount[accountId] == nil { workspaceByAccount[accountId] = workspaceCardId }
        }
        merge.projectLocations[workspaceCardId, default: []].append(location)
        // Folded into the card after the loop (`hubWorkspaceMergedRoster`).
        if workspaceContributions[workspaceCardId] == nil { workspaceOrder.append(workspaceCardId) }
        let contributionIndex = workspaceContributions[workspaceCardId]?.count ?? 0
        workspaceContributions[workspaceCardId, default: []].append(
          HubWorkspaceContribution(entry: sliceEntry, chats: chats, deduplicated: deduplicated)
        )
        machineTargets.append(.projectLink(workspaceCardId: workspaceCardId, contributionIndex: contributionIndex, deduplicated: deduplicated))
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
        let partIndex = extraParts[index].count
        extraParts[index].append(HubExtraContribution(entry: sliceEntry, chats: chats, deduplicated: deduplicated))
        machineTargets.append(.extra(extraIndex: index, partIndex: partIndex, deduplicated: deduplicated))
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
      extraParts.append([HubExtraContribution(entry: sliceEntry, chats: chats, deduplicated: deduplicated)])
      machineTargets.append(.extra(extraIndex: newIndex, partIndex: 0, deduplicated: deduplicated))
      merge.projectOwners[cardId] = location
      merge.projectLocations[cardId, default: []].append(location)
    }
    remoteTargets.append(machineTargets)
  }
  var validUntil: Date?
  for workspaceCardId in workspaceOrder {
    let merged = hubWorkspaceMergedRoster(
      workspaceCardId: workspaceCardId,
      projectLink: workspaceRosterById[workspaceCardId].flatMap { $0 },
      contributions: workspaceContributions[workspaceCardId] ?? [],
      now: now
    )
    merge.mergedRosters[workspaceCardId] = merged
    validUntil = hubEarlierSnoozeExpiry(validUntil, chats: merged.chats, now: now)
  }
  for index in extrasToRecount {
    let recounted = hubRecountedRoster(merge.extraProjects[index].roster, now: now)
    merge.extraProjects[index].roster = recounted
    validUntil = hubEarlierSnoozeExpiry(validUntil, chats: recounted.chats, now: now)
  }
  HubFleetMergeCache.shared.store(HubFleetMergeSnapshot(
    projectLink: projectLink,
    machines: machines,
    workspaceMachineKey: workspaceMachineKey,
    resolverSignature: resolverSignature,
    merge: merge,
    workspaceContributions: workspaceContributions,
    remoteTargets: remoteTargets,
    extraParts: extraParts,
    madeAt: now,
    validUntil: validUntil
  ), expectedGeneration: cacheGeneration)
  return merge
}

/// Drops memoized fleet merge state on account purge/sign-out so no previous
/// account's rosters remain retained in memory.
func hubResetFleetMergeCaches() {
  HubFleetMergeCache.shared.removeAll()
  hubMachineProjectSlices.removeAll()
  hubWorkspaceMerges.removeAll()
}

private struct HubAccountResolverSignature: Equatable {
  let liveIds: Set<String>
  let removedIds: Set<String>
  let mergedTargets: [String: String]
  let projectByCopy: [HubAccountCopyRef: String]
  let projectByIdentity: [String: String]
  let removedByCopy: [HubAccountCopyRef: String]
  let removedByIdentity: [String: String]
  let machineKeys: [String: String]

  init(resolver: HubAccountResolver, workspaceMachineKey: String?, machines: [MachineFleet.Machine]) {
    self.liveIds = resolver.liveIds
    self.removedIds = resolver.removedIds
    self.mergedTargets = resolver.mergedTargets
    self.projectByCopy = resolver.projectByCopy
    self.projectByIdentity = resolver.projectByIdentity
    self.removedByCopy = resolver.removedByCopy
    self.removedByIdentity = resolver.removedByIdentity
    var keys: [String: String] = [:]
    keys.reserveCapacity(machines.count + 1)
    if let workspaceMachineKey, let mapped = resolver.accountMachineKey(workspaceMachineKey) {
      keys[workspaceMachineKey] = mapped
    }
    for machine in machines {
      if let mapped = resolver.accountMachineKey(machine.machineKey) {
        keys[machine.machineKey] = mapped
      }
    }
    self.machineKeys = keys
  }
}

private enum HubRemoteProjectTarget {
  case projectLink(workspaceCardId: String, contributionIndex: Int, deduplicated: Bool)
  case extra(extraIndex: Int, partIndex: Int, deduplicated: Bool)
}

private struct HubExtraContribution {
  let entry: HubMachineProjectSliceEntry
  let chats: [RemoteRosterChat]
  let deduplicated: Bool
}

private final class HubFleetMergeSnapshot {
  let projectLink: [(project: MobileProjectSummary, roster: RemoteRosterProject?)]
  let machines: [MachineFleet.Machine]
  let workspaceMachineKey: String?
  let resolverSignature: HubAccountResolverSignature?
  let merge: HubFleetMerge
  let workspaceContributions: [String: [HubWorkspaceContribution]]
  let remoteTargets: [[HubRemoteProjectTarget]]
  let extraParts: [[HubExtraContribution]]
  let madeAt: Date
  let validUntil: Date?

  init(
    projectLink: [(project: MobileProjectSummary, roster: RemoteRosterProject?)],
    machines: [MachineFleet.Machine],
    workspaceMachineKey: String?,
    resolverSignature: HubAccountResolverSignature?,
    merge: HubFleetMerge,
    workspaceContributions: [String: [HubWorkspaceContribution]],
    remoteTargets: [[HubRemoteProjectTarget]],
    extraParts: [[HubExtraContribution]],
    madeAt: Date,
    validUntil: Date?
  ) {
    self.projectLink = projectLink
    self.machines = machines
    self.workspaceMachineKey = workspaceMachineKey
    self.resolverSignature = resolverSignature
    self.merge = merge
    self.workspaceContributions = workspaceContributions
    self.remoteTargets = remoteTargets
    self.extraParts = extraParts
    self.madeAt = madeAt
    self.validUntil = validUntil
  }
}

private final class HubFleetMergeCache: @unchecked Sendable {
  static let shared = HubFleetMergeCache()

  enum LookupResult {
    case hit(HubFleetMerge)
    case miss(generation: UInt64)
  }

  private let lock = NSLock()
  private var snapshot: HubFleetMergeSnapshot?
  private var generation: UInt64 = 0

  func removeAll() {
    lock.lock()
    generation &+= 1
    snapshot = nil
    lock.unlock()
  }

  func store(_ next: HubFleetMergeSnapshot, expectedGeneration: UInt64) {
    lock.lock()
    // Anti-resurrection & anti-stale-overwrite: drop if `removeAll()` or a
    // newer store already advanced `generation`.
    if generation == expectedGeneration {
      generation &+= 1
      snapshot = next
    }
    lock.unlock()
  }

  func tryReuseOrPatch(
    projectLink: [(project: MobileProjectSummary, roster: RemoteRosterProject?)],
    machines: [MachineFleet.Machine],
    workspaceMachineKey: String?,
    resolverSignature: HubAccountResolverSignature?,
    now: Date
  ) -> LookupResult {
    lock.lock()
    let prev = snapshot
    let capturedGeneration = generation
    lock.unlock()
    guard let prev else { return .miss(generation: capturedGeneration) }
    guard now >= prev.madeAt && (prev.validUntil.map { now < $0 } ?? true) else {
      return .miss(generation: capturedGeneration)
    }
    guard prev.workspaceMachineKey == workspaceMachineKey,
          prev.projectLink.count == projectLink.count,
          prev.machines.count == machines.count,
          prev.resolverSignature == resolverSignature
    else { return .miss(generation: capturedGeneration) }

    for m in machines.indices {
      guard machines[m].machineKey == prev.machines[m].machineKey,
            machines[m].projects.count == prev.machines[m].projects.count
      else { return .miss(generation: capturedGeneration) }
    }

    var changedFocused: [Int] = []
    for i in projectLink.indices {
      if projectLink[i].project != prev.projectLink[i].project || projectLink[i].roster != prev.projectLink[i].roster {
        changedFocused.append(i)
      }
    }

    var changedRemote: [(machineIndex: Int, projectIndex: Int)] = []
    for m in machines.indices {
      // O(1) CoW buffer identity check skips every untouched machine immediately.
      if machines[m].projects == prev.machines[m].projects { continue }
      let oldProjects = prev.machines[m].projects
      let newProjects = machines[m].projects
      for p in newProjects.indices where oldProjects[p] != newProjects[p] {
        changedRemote.append((m, p))
      }
    }

    if changedFocused.isEmpty && changedRemote.isEmpty {
      return .hit(prev.merge)
    }

    // Verify every workspace change preserves project identity and chat id set
    // (so `seenChatIds` and cross-machine matching stay identical).
    for i in changedFocused {
      guard projectLink[i].project == prev.projectLink[i].project,
            let oldRoster = prev.projectLink[i].roster,
            let newRoster = projectLink[i].roster,
            oldRoster.projectId == newRoster.projectId,
            oldRoster.rootPath == newRoster.rootPath,
            oldRoster.repoOriginUrl == newRoster.repoOriginUrl,
            oldRoster.accountProjectId == newRoster.accountProjectId,
            oldRoster.chats.count == newRoster.chats.count
      else { return .miss(generation: capturedGeneration) }
      for j in oldRoster.chats.indices {
        if oldRoster.chats[j].id != newRoster.chats[j].id {
          return .miss(generation: capturedGeneration)
        }
      }
    }

    // Verify every remote project change is a pure chat-content update (same
    // ownerProject metadata, same lanes, same chat ids and laneIds, and not
    // deduplicated), so `laneOwners`, `chatOwners`, `projectOwners`,
    // `projectLocations` and `accountIdByCardId` stay bit-for-bit identical.
    for item in changedRemote {
      let target = prev.remoteTargets[item.machineIndex][item.projectIndex]
      switch target {
      case let .projectLink(_, _, deduplicated):
        guard !deduplicated else { return .miss(generation: capturedGeneration) }
      case let .extra(extraIndex, _, deduplicated):
        guard !deduplicated, !prev.extraParts[extraIndex].contains(where: \.deduplicated) else {
          return .miss(generation: capturedGeneration)
        }
      }
      let oldRemote = prev.machines[item.machineIndex].projects[item.projectIndex]
      let newRemote = machines[item.machineIndex].projects[item.projectIndex]
      guard oldRemote.projectId == newRemote.projectId,
            oldRemote.displayName == newRemote.displayName,
            oldRemote.rootPath == newRemote.rootPath,
            oldRemote.lastOpenedAt == newRemote.lastOpenedAt,
            oldRemote.iconDataUrl == newRemote.iconDataUrl,
            oldRemote.booted == newRemote.booted,
            oldRemote.accountProjectId == newRemote.accountProjectId,
            oldRemote.githubRepoId == newRemote.githubRepoId,
            oldRemote.repoOriginUrl == newRemote.repoOriginUrl,
            oldRemote.lanes == newRemote.lanes,
            oldRemote.chats.count == newRemote.chats.count
      else { return .miss(generation: capturedGeneration) }
      for j in oldRemote.chats.indices {
        if oldRemote.chats[j].id != newRemote.chats[j].id
            || oldRemote.chats[j].laneId != newRemote.chats[j].laneId {
          return .miss(generation: capturedGeneration)
        }
      }
    }

    // Patch only the affected workspace/extra merged rosters while sharing all
    // unchanged CoW dictionaries (`chatOwners`, `laneOwners`, `projectLocations`).
    var nextMerge = prev.merge
    var nextWorkspaceContributions = prev.workspaceContributions
    var nextExtraParts = prev.extraParts
    var dirtyWorkspaceIds = Set<String>()
    var dirtyExtraIndices = Set<Int>()

    for i in changedFocused {
      let workspaceCardId = projectLink[i].project.id
      if nextWorkspaceContributions[workspaceCardId] != nil {
        dirtyWorkspaceIds.insert(workspaceCardId)
      }
    }

    for item in changedRemote {
      let newRemote = machines[item.machineIndex].projects[item.projectIndex]
      switch prev.remoteTargets[item.machineIndex][item.projectIndex] {
      case let .projectLink(workspaceCardId, contributionIndex, _):
        guard var contributions = nextWorkspaceContributions[workspaceCardId],
              contributionIndex < contributions.count
        else { return .miss(generation: capturedGeneration) }
        let patchedEntry = patchHubMachineProjectSlice(
          oldEntry: contributions[contributionIndex].entry,
          newRemote: newRemote
        )
        contributions[contributionIndex] = HubWorkspaceContribution(
          entry: patchedEntry,
          chats: patchedEntry.slice.chats,
          deduplicated: false
        )
        nextWorkspaceContributions[workspaceCardId] = contributions
        dirtyWorkspaceIds.insert(workspaceCardId)
      case let .extra(extraIndex, partIndex, _):
        guard extraIndex < nextExtraParts.count, partIndex < nextExtraParts[extraIndex].count else {
          return .miss(generation: capturedGeneration)
        }
        let patchedEntry = patchHubMachineProjectSlice(
          oldEntry: nextExtraParts[extraIndex][partIndex].entry,
          newRemote: newRemote
        )
        nextExtraParts[extraIndex][partIndex] = HubExtraContribution(
          entry: patchedEntry,
          chats: patchedEntry.slice.chats,
          deduplicated: false
        )
        dirtyExtraIndices.insert(extraIndex)
      }
    }

    var nextValidUntil = prev.validUntil
    for workspaceCardId in dirtyWorkspaceIds {
      let workspaceRoster = projectLink.first(where: { $0.project.id == workspaceCardId })?.roster
      let contributions = nextWorkspaceContributions[workspaceCardId] ?? []
      let merged = makeHubWorkspaceMergedRoster(
        workspaceCardId: workspaceCardId,
        projectLink: workspaceRoster,
        contributions: contributions,
        now: now
      )
      nextMerge.mergedRosters[workspaceCardId] = merged
      nextValidUntil = hubEarlierSnoozeExpiry(nextValidUntil, chats: merged.chats, now: now)
    }

    for extraIndex in dirtyExtraIndices {
      let parts = nextExtraParts[extraIndex]
      guard let first = parts.first else { continue }
      let cardId = nextMerge.extraProjects[extraIndex].summary.id
      var roster = first.entry.remote
      roster.projectId = cardId
      roster.lanes = first.entry.slice.lanes
      roster.chats = first.chats
      roster.chatTotal = first.entry.remote.unloadedChatCount > 0
        ? first.chats.count + first.entry.remote.unloadedChatCount
        : nil
      if parts.count > 1 {
        var totalLanes = roster.lanes.count
        var totalChats = roster.chats.count
        for part in parts.dropFirst() {
          totalLanes += part.entry.slice.lanes.count
          totalChats += part.chats.count
        }
        roster.lanes.reserveCapacity(totalLanes)
        roster.chats.reserveCapacity(totalChats)
        for part in parts.dropFirst() {
          let unloaded = roster.unloadedChatCount + part.entry.remote.unloadedChatCount
          roster.lanes.append(contentsOf: part.entry.slice.lanes)
          roster.chats.append(contentsOf: part.chats)
          roster.chatTotal = unloaded > 0 ? roster.chats.count + unloaded : nil
        }
      }
      let recounted = hubRecountedRoster(roster, now: now)
      nextMerge.extraProjects[extraIndex].roster = recounted
      nextValidUntil = hubEarlierSnoozeExpiry(nextValidUntil, chats: recounted.chats, now: now)
    }

    store(HubFleetMergeSnapshot(
      projectLink: projectLink,
      machines: machines,
      workspaceMachineKey: workspaceMachineKey,
      resolverSignature: resolverSignature,
      merge: nextMerge,
      workspaceContributions: nextWorkspaceContributions,
      remoteTargets: prev.remoteTargets,
      extraParts: nextExtraParts,
      madeAt: now,
      validUntil: nextValidUntil
    ), expectedGeneration: capturedGeneration)
    return .hit(nextMerge)
  }
}

private func patchHubMachineProjectSlice(
  oldEntry: HubMachineProjectSliceEntry,
  newRemote: RemoteRosterProject
) -> HubMachineProjectSliceEntry {
  let oldChats = oldEntry.remote.chats
  let newChats = newRemote.chats
  var chats = oldEntry.slice.chats
  for index in newChats.indices where oldChats[index] != newChats[index] {
    var copy = newChats[index]
    copy.laneId = chats[index].laneId
    chats[index] = copy
  }
  let oldSlice = oldEntry.slice
  let slice = HubMachineProjectSlice(
    identity: oldSlice.identity,
    repoIdentity: oldSlice.repoIdentity,
    folder: oldSlice.folder,
    ownerProject: oldSlice.ownerProject,
    lanes: oldSlice.lanes,
    laneOwners: oldSlice.laneOwners,
    chats: chats,
    chatOwners: oldSlice.chatOwners
  )
  return HubMachineProjectSliceEntry(remote: newRemote, slice: slice)
}

private func hubEarlierSnoozeExpiry(_ current: Date?, chats: [RemoteRosterChat], now: Date) -> Date? {
  var earliest = current
  for index in chats.indices {
    guard chats[index].status == .running,
          chats[index].lead == nil,
          let raw = chats[index].snoozedUntil,
          let until = workParsedDate(raw),
          until > now
    else { continue }
    if let existing = earliest {
      if until < existing { earliest = until }
    } else {
      earliest = until
    }
  }
  return earliest
}

/// One machine's project as `hubMergeFleetRosters` adds it: its lanes and
/// chats under that machine's namespaced lane ids, and who owns each.
private struct HubMachineProjectSlice {
  let identity: String?
  let repoIdentity: String?
  let folder: String?
  let ownerProject: MobileProjectSummary
  let lanes: [RemoteRosterLane]
  /// In roster order; a later duplicate lane id overwrites an earlier one.
  let laneOwners: [(String, HubRemoteOwner)]
  let chats: [RemoteRosterChat]
  /// Parallel to `chats`.
  let chatOwners: [HubRemoteOwner]
}

/// A class so a workspace card's merge can tell an unchanged slice by identity.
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
    repoIdentity: hubRepoIdentity(originUrl: remote.repoOriginUrl),
    folder: hubProjectFolderKey(remote.rootPath, displayName: remote.displayName),
    ownerProject: ownerProject,
    lanes: lanes,
    laneOwners: laneOwners,
    chats: chats,
    chatOwners: chatOwners
  )
  return HubMachineProjectSliceEntry(remote: remote, slice: slice)
}

/// One other machine's copy folded into a workspace card, in merge order.
private struct HubWorkspaceContribution {
  let entry: HubMachineProjectSliceEntry
  /// The slice's chats less those an earlier roster listed.
  let chats: [RemoteRosterChat]
  let deduplicated: Bool
}

/// What a workspace card's merged roster is made from. Slices compare by
/// identity; the key holds them, so an address cannot be reused meanwhile.
private struct HubWorkspaceMergeKey: Equatable {
  let projectLink: RemoteRosterProject?
  let parts: [HubMachineProjectSliceEntry]

  static func == (lhs: HubWorkspaceMergeKey, rhs: HubWorkspaceMergeKey) -> Bool {
    lhs.projectLink == rhs.projectLink
      && lhs.parts.count == rhs.parts.count
      && zip(lhs.parts, rhs.parts).allSatisfy { $0 === $1 }
  }
}

/// The last merged roster per workspace card. A delta changes one machine's one
/// project; every other card's inputs are the same slices, and reusing its
/// roster also keeps its arrays, so the card memo compares it at once.
private let hubWorkspaceMerges = WorkKeyedLastValueMemo<HubWorkspaceMergeKey, HubClockBoundValue<RemoteRosterProject>>(
  capacity: 512
)

/// A workspace card's roster with the other machines' copies added, recounted.
private func hubWorkspaceMergedRoster(
  workspaceCardId: String,
  projectLink: RemoteRosterProject?,
  contributions: [HubWorkspaceContribution],
  now: Date
) -> RemoteRosterProject {
  func make() -> RemoteRosterProject {
    makeHubWorkspaceMergedRoster(workspaceCardId: workspaceCardId, projectLink: projectLink, contributions: contributions, now: now)
  }
  // A chat another roster already listed was dropped from a part: which ones
  // depends on more than these parts, so that card is not memoized.
  guard !contributions.contains(where: \.deduplicated) else { return make() }
  let key = HubWorkspaceMergeKey(projectLink: projectLink, parts: contributions.map(\.entry))
  // `runningCount` leaves out snoozed chats, so it also lapses with the clock.
  return hubWorkspaceMerges.value(id: workspaceCardId, key: key, isFresh: { $0.isFresh(at: now) }) {
    let roster = make()
    return HubClockBoundValue(value: roster, chats: roster.chats, now: now)
  }.value
}

private func makeHubWorkspaceMergedRoster(
  workspaceCardId: String,
  projectLink: RemoteRosterProject?,
  contributions: [HubWorkspaceContribution],
  now: Date
) -> RemoteRosterProject {
  var target = projectLink ?? RemoteRosterProject(
    projectId: workspaceCardId,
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
  var totalLanes = target.lanes.count
  var totalChats = target.chats.count
  for contribution in contributions {
    totalLanes += contribution.entry.slice.lanes.count
    totalChats += contribution.chats.count
  }
  target.lanes.reserveCapacity(totalLanes)
  target.chats.reserveCapacity(totalChats)
  for contribution in contributions {
    // Chats a paged roster has not loaded yet, from either side.
    let unloaded = target.unloadedChatCount + contribution.entry.remote.unloadedChatCount
    target.lanes.append(contentsOf: contribution.entry.slice.lanes)
    target.chats.append(contentsOf: contribution.chats)
    target.chatTotal = unloaded > 0 ? target.chats.count + unloaded : nil
  }
  return hubRecountedRoster(target, now: now)
}

private func hubRecountedRoster(_ roster: RemoteRosterProject, now: Date = Date()) -> RemoteRosterProject {
  var copy = roster
  var runningCount = 0
  var attentionCount = 0
  var alreadySorted = true
  var prevActivity: String?
  for index in copy.chats.indices {
    if copy.chats[index].status == .running {
      if copy.chats[index].lead != nil || copy.chats[index].snoozedUntil == nil
          || !isSessionSnoozed(copy.chats[index].snoozeState, now: now) {
        runningCount += 1
      }
    }
    if copy.chats[index].needsAttention {
      attentionCount += 1
    }
    if alreadySorted {
      let at = copy.chats[index].lastActivityAt ?? ""
      if let prev = prevActivity, at > prev {
        alreadySorted = false
      }
      prevActivity = at
    }
  }
  copy.runningCount = runningCount
  copy.attentionCount = attentionCount
  if !alreadySorted && copy.chats.count > 1 {
    var keys: [(index: Int, activity: String)] = []
    keys.reserveCapacity(copy.chats.count)
    for index in copy.chats.indices {
      keys.append((index: index, activity: copy.chats[index].lastActivityAt ?? ""))
    }
    keys.sort { $0.activity > $1.activity }
    var sortedChats: [RemoteRosterChat] = []
    sortedChats.reserveCapacity(copy.chats.count)
    for key in keys {
      sortedChats.append(copy.chats[key.index])
    }
    copy.chats = sortedChats
  }
  return copy
}

/// A project's folder name, lowercased: the fallback match between machines
/// when no repository origin is known.
func hubProjectFolderKey(_ rootPath: String?, displayName: String?) -> String? {
  if let rootPath, !rootPath.isEmpty {
    let trimmed: Substring = (rootPath.first?.isWhitespace == true || rootPath.last?.isWhitespace == true)
      ? Substring(rootPath.trimmingCharacters(in: .whitespacesAndNewlines))
      : rootPath[...]
    if !trimmed.isEmpty {
      var end = trimmed.endIndex
      while end > trimmed.startIndex {
        let prev = trimmed.index(before: end)
        let ch = trimmed[prev]
        if ch == "/" || ch == "\\" {
          end = prev
        } else {
          break
        }
      }
      if end > trimmed.startIndex {
        var start = end
        while start > trimmed.startIndex {
          let prev = trimmed.index(before: start)
          let ch = trimmed[prev]
          if ch == "/" || ch == "\\" { break }
          start = prev
        }
        if start < end {
          return trimmed[start..<end].lowercased()
        }
      }
    }
  }
  guard let name = displayName, !name.isEmpty else { return nil }
  let trimmed = (name.first?.isWhitespace == true || name.last?.isWhitespace == true)
    ? name.trimmingCharacters(in: .whitespacesAndNewlines)
    : name
  guard !trimmed.isEmpty else { return nil }
  return trimmed.lowercased()
}

/// Pure: a machine roster with the phone's local cache of the active project
/// laid over it (its lanes and chats added or merged), recounted.
func hubMergedRoster(
  remote: RemoteRosterProject,
  local: RemoteRosterProject,
  preserveRemoteTurnLiveness: Bool = true
) -> RemoteRosterProject {
  var merged = remote

  var laneIds = Set<String>()
  laneIds.reserveCapacity(merged.lanes.count + local.lanes.count)
  for index in merged.lanes.indices { laneIds.insert(merged.lanes[index].id) }
  for lane in local.lanes where laneIds.insert(lane.id).inserted {
    merged.lanes.append(lane)
  }

  var chatIndexById: [String: Int] = [:]
  chatIndexById.reserveCapacity(merged.chats.count + local.chats.count)
  for index in merged.chats.indices { chatIndexById[merged.chats[index].id] = index }
  for localChat in local.chats {
    if let index = chatIndexById[localChat.id] {
      merged.chats[index] = merged.chats[index].merging(
        local: localChat,
        preserveRemoteTurnLiveness: preserveRemoteTurnLiveness
      )
    } else {
      chatIndexById[localChat.id] = merged.chats.count
      merged.chats.append(localChat)
    }
  }

  merged.booted = remote.booted || local.booted
  return hubRecountedRoster(merged).excludingIdentityChats()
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
      failures.append("\(sync.workspaceMachineDisplayName): \(error.localizedDescription)")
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
