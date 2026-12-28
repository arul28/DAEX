import SwiftUI

extension FilesRootContent {
  var filesStatus: SyncDomainStatus { inputs.filesStatus }

  var selectedWorkspace: FilesWorkspace? { browser.selectedWorkspace }

  /// The person's own pick: the open file belongs to the workspace they left.
  var selectedWorkspaceBinding: Binding<String> {
    Binding(
      // The one whose tree is drawn, also while the selected one is not listed.
      get: { selectedWorkspace?.id ?? selectedWorkspaceId ?? "" },
      set: { workspaceId in
        guard workspaceId != selectedWorkspaceId else { return }
        browser.shown.selectedWorkspaceId = workspaceId
        browser.shown.navigationPath = []
        workspacePicks += 1
      }
    )
  }

  var transitionNamespace: Namespace.ID? {
    ADEMotion.allowsMatchedGeometry(reduceMotion: reduceMotion) ? fileTransitionNamespace : nil
  }

  /// The workspace's computer counts as online on screen. A link that is
  /// coming back after a pause in the background still does: a read then
  /// waits for it.
  var canUseLiveFileActions: Bool {
    if let workspace = selectedWorkspace, workspace.machineName != nil {
      guard let parsed = workParseRemoteLaneId(workspace.id) else { return true }
      // The open computer's other checkout answers over the open link.
      if parsed.machineKey != syncService.workspaceMachineKey {
        return syncService.machineFleet?.isLive(parsed.machineKey) == true
      }
    }
    return inputs.connectionState == .connected && inputs.projectHostIsLive
  }

  var needsRepairing: Bool {
    !inputs.hasHostProfile && !workspaces.isEmpty
  }

  @MainActor
  func refreshFromPullGesture() async {
    await reload(refreshRemote: true)
    if errorMessage == nil {
      withAnimation(ADEMotion.emphasis(reduceMotion: reduceMotion)) {
        refreshFeedbackToken += 1
      }
    }
  }

  /// Re-reads only the phone's cached workspaces after a local projection bump
  /// without asking any machine (so projection writes can never loop).
  @MainActor
  func reloadCachedWorkspaces() async {
    let requestedProjectId = syncService.activeProjectId
    let localIsSent = syncService.laneComputerLink(nil) == .up
    let cached = await syncService.cachedFilesWorkspaces()
    guard !Task.isCancelled, syncService.activeProjectId == requestedProjectId else { return }
    applyWorkspaces(local: cached, localLanes: nil, localIsSent: localIsSent, final: hasLoadedWorkspaces)
  }

  /// Lists the workspaces. The phone's cached list paints first, then asks this
  /// machine and the other live machines (in parallel, each slow or failing one
  /// changes nothing), repainting as each answers.
  @MainActor
  func reload(refreshRemote: Bool = false) async {
    let requestedProjectId = syncService.activeProjectId
    if browser.shown.localWorkspaces.isEmpty {
      let cached = await syncService.cachedFilesWorkspaces()
      guard !Task.isCancelled, syncService.activeProjectId == requestedProjectId else { return }
      if !cached.isEmpty {
        applyWorkspaces(local: cached, localLanes: nil, final: false)
      }
    }
    // Only the tab task loads proofs. A slow owner must not delay the tree.
    if refreshRemote { proofRefresh &+= 1 }
    var localIsSent = false
    do {
      if refreshRemote {
        try? await syncService.refreshLaneSnapshots()
      }
      async let loadedLanesTask = syncService.fetchLanes()
      // Without its computer that is the phone's saved list.
      let asksComputer = syncService.laneComputerLink(nil) == .up
      let loadedWorkspaces = try await syncService.listWorkspaces()
      localIsSent = asksComputer
      let loadedLanes = (try? await loadedLanesTask) ?? browser.shown.localLanes
      guard !Task.isCancelled, syncService.activeProjectId == requestedProjectId else { return }
      applyWorkspaces(local: loadedWorkspaces, localLanes: loadedLanes, final: false)
      if errorMessage != nil {
        errorMessage = nil
      }
    } catch is CancellationError {
      return
    } catch {
      guard !Task.isCancelled, syncService.activeProjectId == requestedProjectId else { return }
      let message = SyncUserFacingError.message(for: error)
      if errorMessage != message {
        errorMessage = message
      }
    }
    let remote = await filesRemoteMachineLanes(syncService: syncService)
    guard !Task.isCancelled, syncService.activeProjectId == requestedProjectId else { return }
    applyWorkspaces(
      local: browser.shown.localWorkspaces,
      localLanes: nil,
      localIsSent: localIsSent,
      remote: remote,
      final: true
    )
  }

  /// Merges this machine's and the other machines' lists and keeps the
  /// selection. A selected workspace that is not listed stays selected until
  /// its own machine has answered without it: before the machines were asked
  /// (`final` false), and while this machine's list is only the saved one
  /// (`localIsSent` false).
  @MainActor
  func applyWorkspaces(
    local: [FilesWorkspace],
    localLanes nextLocalLanes: [LaneSummary]?,
    localIsSent: Bool = false,
    remote: [String: [FilesRemoteLane]]? = nil,
    final: Bool
  ) {
    var shown = browser.shown
    shown.localWorkspaces = local
    if let nextLocalLanes { shown.localLanes = nextLocalLanes }
    if let remote {
      let repos = workspaceRepos()
      let rosterLanes = filesRemoteLanes(of: repos, sync: syncService)
      var answers = remote
      var listed: [String] = []
      for repo in repos where !listed.contains(repo.machineKey) {
        listed.append(repo.machineKey)
        // Dropped before it was asked here: its lanes as it last sent them.
        guard answers[repo.machineKey] == nil,
          syncService.machineFleet?.machine(for: repo.machineKey)?.answeredRecently() == true,
          !shown.remoteLanes.contains(where: { $0.machineKey == repo.machineKey })
        else { continue }
        answers[repo.machineKey] = repos.filter { $0.machineKey == repo.machineKey }.flatMap { rosterLanes[$0.id] ?? [] }
      }
      shown.takeRemote(answers, listed: listed, inUse: browser.workspacesInUse)
    }
    shown.merge()
    if final { shown.hasLoadedWorkspaces = true }
    let merged = shown.workspaces
    let moved = shown.newIds(of: browser.workspacesInUse, in: browser.shown)
    shown.follow(moved)
    // A pane opens on the chat's own lane workspace; every other caller keeps
    // the first workspace (or the one the user already chose).
    let preferredLaneWorkspaceId = preferredLaneId.flatMap { filesWorkspace(ofLane: $0, in: merged)?.id }
    let current = shown.selectedWorkspaceId.flatMap { candidate in
      let mayCome = !final || (!localIsSent && workParseRemoteLaneId(candidate) == nil)
      // The same id in another copy, once its own copy is gone, is another lane.
      let copy = browser.shown.remoteLanes.first { $0.lane.id == candidate }?.checkoutProjectId
      let isListed = merged.contains { $0.id == candidate && (copy == nil || $0.checkoutProjectId == copy) }
      return mayCome || isListed ? candidate : nil
    }
    let next = current ?? preferredLaneWorkspaceId ?? merged.first?.id
    if shown.selectedWorkspaceId != next {
      // The open file's workspace is gone.
      if shown.selectedWorkspaceId != nil { shown.navigationPath = [] }
      shown.selectedWorkspaceId = next
    }
    browser.show(shown, moved: moved)
  }

  /// The other computers whose lanes stay listed without an answer: for a day
  /// after they last sent something (`answeredRecently`). DAEX Cloud computers
  /// only while they are awake: see `cloudLanesAtRest`. The open computer's
  /// other checkouts stay as its own lanes do.
  @MainActor
  private func workspaceRepos() -> [WorkRemoteMachineRepo] {
    syncService.workspaceMachineOtherCheckouts() + syncService.remoteReposForActiveProject().filter { repo in
      guard let machine = syncService.machineFleet?.machine(for: repo.machineKey) else { return false }
      if machine.isCloud { return isAwakeCloudMachine(repo.machineKey) }
      return machine.listsWork || machine.answeredRecently()
    }
  }

  @MainActor
  private func isAwakeCloudMachine(_ machineKey: String) -> Bool {
    syncService.machineFleet?.isLive(machineKey) == true
      || syncService.cloudServerInstance(fleetKey: machineKey)?.isAwake == true
  }

  /// The project's lanes on DAEX Cloud while none of its computers there is
  /// awake: the picker lists them and opens none. A deleted computer has none.
  @MainActor
  func cloudLanesAtRest() -> [FilesRemoteLane] {
    if syncService.isCloudFleetKey(syncService.workspaceMachineKey), inputs.connectionState == .connected { return [] }
    let repos = syncService.listedRemoteReposForActiveProject().filter { repo in
      syncService.isCloudFleetKey(repo.machineKey)
        && !repo.machineKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix)
        && !syncService.cloudComputerLeftAccount(fleetKey: repo.machineKey)
    }
    guard !repos.contains(where: { isAwakeCloudMachine($0.machineKey) }) else { return [] }
    let rosterLanes = filesRemoteLanes(of: repos, sync: syncService)
    let lanes = repos.flatMap { rosterLanes[$0.id] ?? [] }
    let listed = Set(lanes.map(\.lane.id))
    let machineKeys = Set(repos.map(\.machineKey))
    // One with an open file is listed on its own account.
    return lanes + browser.shown.remoteLanes.filter { kept in
      guard let machineKey = kept.machineKey else { return false }
      return machineKeys.contains(machineKey) && !listed.contains(kept.lane.id)
    }
  }

  @MainActor
  func loadProofArtifacts(_ key: FilesProofArtifactsReloadKey) async {
    guard let workspace = key.workspace else {
      proofResult = nil
      return
    }
    if proofResult?.workspace != workspace { proofResult = nil }
    let result: FilesProofResult
    do {
      guard workspace.owner != nil else { throw syncLaneMachineListsNoCheckout }
      let rows = try await syncService.fetchComputerUseArtifacts(ownerKind: "lane", ownerId: workspace.laneId)
      result = FilesProofResult(
        workspace: workspace,
        artifacts: Array(rows.sorted { $0.createdAt > $1.createdAt }.prefix(6)), error: nil
      )
    } catch is CancellationError {
      return
    } catch {
      result = FilesProofResult(workspace: workspace, artifacts: [], error: error.localizedDescription)
    }

    // A switch cancels the previous task, including across A -> B -> A.
    guard !Task.isCancelled, key == proofArtifactsReloadKey else { return }
    if proofResult != result { proofResult = result }
  }

  @MainActor
  func handleRequestedNavigation() async {
    guard let request = syncService.requestedFilesNavigation else { return }
    // Only the open file's workspace may be listed yet, or the lane is newer.
    if resolveFilesWorkspace(for: request, in: workspaces) == nil {
      await reload()
    }
    guard let workspace = resolveFilesWorkspace(for: request, in: workspaces) else {
      let message = "The requested lane workspace is not cached on this phone yet. Refresh Files and try again."
      if errorMessage != message {
        errorMessage = message
      }
      syncService.requestedFilesNavigation = nil
      return
    }
    selectedWorkspaceId = workspace.id
    if let searchQuery = request.searchQuery, !searchQuery.isEmpty {
      // Several files share this name; search lets the user pick the right one.
      selectedFileTransitionPath = nil
      navigationPath = []
      pendingSearchQuery = searchQuery
      isSearchPresented = true
    } else if let relativePath = request.relativePath, !relativePath.isEmpty {
      if request.pathKind == .directory {
        openDirectory(relativePath, in: workspace)
      } else {
        selectedFileTransitionPath = relativePath
        openFile(relativePath, in: workspace, focusLine: request.focusLine)
      }
    } else {
      selectedFileTransitionPath = nil
      navigationPath = []
    }
    syncService.requestedFilesNavigation = nil
  }

  /// Shows a folder: the tree expands down to it (and the phone pops back to
  /// the tree).
  func openDirectory(_ parentPath: String, in workspace: FilesWorkspace) {
    selectedWorkspaceId = workspace.id
    treeModel.reveal(parentPath, isDirectory: true, in: workspace.id)
    if !duoLayout.isWide || embeddedInPane {
      navigationPath = []
    }
  }

  func openFile(_ relativePath: String, in workspace: FilesWorkspace, focusLine: Int?) {
    selectedWorkspaceId = workspace.id
    selectedFileTransitionPath = relativePath
    // A file that is open already stays where it is, or goes to the line.
    let open = duoWindowPrimaryEditor
    if open?.workspaceId != workspace.id || open?.path != relativePath {
      FilesDetailModel.startOver(
        relativePath,
        workspaceId: workspace.id,
        slot: embeddedInPane ? .pane : .main,
        scope: syncService.screenScope
      )
    }
    treeModel.reveal(relativePath, isDirectory: false, in: workspace.id)
    treeModel.noteOpened(relativePath, in: workspace.id)
    navigationPath = [.editor(workspaceId: workspace.id, relativePath: relativePath, focusLine: focusLine)]
  }
}

/// The lanes of the copies in `repos`, by copy (`WorkRemoteMachineRepo.id`): as
/// `read` from it, else as its roster names them. Two copies on one machine can
/// hold a lane with one id: each is a workspace of its own, read in its copy.
@MainActor
private func filesRemoteLanes(
  of repos: [WorkRemoteMachineRepo],
  read: [String: [LaneSummary]] = [:],
  sync: SyncService
) -> [String: [FilesRemoteLane]] {
  let ids = sync.copyLaneIds(of: repos) { repo in
    (read[repo.id] ?? []).compactMap { workParseRemoteLaneId($0.id)?.laneId }
  }
  let folders = ProjectCopyMachine.secondCopyFolders(of: repos, workspaceMachineKey: sync.workspaceMachineKey)
  return repos.reduce(into: [:]) { byCopy, repo in
    let lanes = read[repo.id] ?? laneRemoteRosterSnapshots(repo).map(\.lane).filter { $0.archivedAt == nil }
    byCopy[repo.id] = lanes.map { lane in
      var lane = lane
      lane.id = ids.laneId(lane.id, in: repo)
      return FilesRemoteLane(
        lane: lane, machineName: repo.machineName, checkoutProjectId: repo.projectId, copyFolder: folders[repo.id]
      )
    }
  }
}

/// The files of a lane in another copy of the project, asked of that copy: the
/// workspace the Files tab lists for it. Nil when the copy has no such lane.
@MainActor
func filesWorkspaceOfOtherCheckout(laneId: String, sync: SyncService) async throws -> FilesWorkspace? {
  let repo = try sync.requireRemoteLaneRepo(laneId: laneId)
  let snapshots = try await sync.fetchRemoteLaneSnapshots(
    repo: repo, timeoutNanoseconds: LaneRemoteMachinesModel.readTimeoutNanoseconds
  )
  let plainId = workParseRemoteLaneId(laneId)?.laneId
  guard var lane = snapshots.first(where: { workParseRemoteLaneId($0.lane.id)?.laneId == plainId })?.lane else { return nil }
  lane.id = laneId
  return FilesRemoteLane(lane: lane, machineName: repo.machineName, checkoutProjectId: repo.projectId).workspace
}

/// This project's lanes in its other checkouts on every live machine, by
/// machine. A machine that is not live, or whose reads all failed, is not in it.
/// With several checkouts on one, a read that failed gives its roster's lanes.
@MainActor
func filesRemoteMachineLanes(syncService: SyncService) async -> [String: [FilesRemoteLane]] {
  let workspaceLinkLive = syncService.workspaceMachineKey.map(syncService.isWorkspaceOwnerLive) == true
  let repos = (workspaceLinkLive ? syncService.workspaceMachineOtherCheckouts() : [])
    + syncService.listedRemoteReposForActiveProject().filter { repo in
      syncService.machineFleet?.isLive(repo.machineKey) == true
    }
  guard !repos.isEmpty else { return [:] }
  var read: [String: [LaneSummary]] = [:]
  await withTaskGroup(of: (WorkRemoteMachineRepo, [LaneListSnapshot]?).self) { group in
    for repo in repos {
      group.addTask { @MainActor in
        let snapshots = try? await syncService.fetchRemoteLaneSnapshots(
          repo: repo,
          timeoutNanoseconds: LaneRemoteMachinesModel.readTimeoutNanoseconds
        )
        return (repo, snapshots)
      }
    }
    for await (repo, snapshots) in group {
      read[repo.id] = snapshots?.map(\.lane).filter { $0.archivedAt == nil }
    }
  }
  let lanes = filesRemoteLanes(of: repos, read: read, sync: syncService)
  return Dictionary(grouping: repos, by: \.machineKey).compactMapValues { checkouts in
    guard checkouts.contains(where: { read[$0.id] != nil }) else { return nil }
    return checkouts.flatMap { lanes[$0.id] ?? [] }
  }
}
