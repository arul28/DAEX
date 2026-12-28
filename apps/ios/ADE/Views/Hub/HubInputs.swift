import SwiftUI

/// The chat over the Hub, kept beside `HubRootView`: whether one is open
/// decides what the Hub reads at all.
@MainActor
@Observable
final class HubPresence {
  var openChat: HubChatTarget?
}

/// Everything `HubRootView` draws, or starts work for, from the app's shared
/// stores. They publish many times a second while a chat streams; the Hub's
/// body runs only when one of these changed. A field its body reads from a
/// store must be here, or it goes stale.
struct HubInputs: Equatable {
  /// A change the cards show, or that ends a wait for a computer: they are
  /// built again at once.
  struct CardsKey: Equatable {
    let userId: String?
    let accountRevision: Int
    let accountMachines: [String]
    let projects: [MobileProjectSummary]
    let activeProjectId: String?
    let workspaceLinkKey: String?
    let workspaceListsWork: Bool
    /// Its chats and lanes are on the cards (`MachineRowState`).
    let workspaceShowsWork: Bool
    let link: SyncPresentedLink
    let rosterIsLive: Bool
    let dialFailed: Bool
  }

  struct ActiveProjectKey: Equatable {
    let projectId: String?
    let workRevision: Int
    let lanesRevision: Int
  }

  /// Roster traffic of any computer. O(machines): the rows are not compared.
  struct RostersKey: Equatable {
    let workspaceRevision: Int
    let machines: [HubFleetMachineTaskToken]
    let restingCloud: [MachineFleet.Machine]
  }

  struct RosterRequestKey: Equatable {
    let connectionState: RemoteConnectionState
    let projectIds: [String]
  }

  struct AutoConnectKey: Equatable {
    let userId: String?
    let onlineMachines: [String]
    let connectionState: RemoteConnectionState
    let fleetCount: Int
    let cloudServerReadFinished: Bool
  }

  struct CloudWakeFailure: Equatable {
    let fleetKey: String
    let message: String
  }

  // MARK: What asks the Hub for something

  /// The Hub is what the person sees: no project, and no chat over it.
  let isInFront: Bool
  let scope: String?
  let deepLinkKey: String?
  let notice: HubNotice?
  let isCoveredBySheet: Bool
  let isCoveredByDrawerOrSettings: Bool
  let projectOpenFailure: SyncProjectOpenFailure?
  let autoDisconnectNotice: MachineFleet.MachineAutoDisconnectNotice?
  let cloudLaunchRequested: Bool
  let scoutsLinkId: UUID?

  // MARK: What it draws

  let hasIdentity: Bool
  let isSignedIn: Bool
  let showsLive: Bool
  let isUnreachable: Bool
  let hasProjects: Bool
  let status: HubAccountStatusInputs
  let workspaceRowState: MachineRowState
  /// The other computers whose agents show dimmed.
  let awayMachines: [String: WorkAwayMachine]
  let chatsAvailable: Bool
  let chatsAttentionCount: Int
  let activityPresented: Bool
  let cloudLaunchIsReady: Bool
  let wakingCloudName: String?
  let cloudWakeFailure: CloudWakeFailure?
  let workspaceCanStoreIcon: Bool
  let iconMachineKeys: Set<String>
  let layoutKey: String?
  let machineLayoutKey: String?

  /// Something to say under the list, besides lane sharing.
  var hasNotice: Bool { cloudLaunchIsReady || wakingCloudName != nil || cloudWakeFailure != nil }

  // MARK: Work it starts. Nil while the Hub is not in front

  let cards: CardsKey?
  let launchRevision: Int?
  let isSwitchingProject: Bool?
  let activeProject: ActiveProjectKey?
  let rosters: RostersKey?
  let rosterRequest: RosterRequestKey?
  let personalChats: String?
  let hasForeignLaunches: Bool
  let autoConnect: AutoConnectKey?

  @MainActor
  init(sync: SyncService, fleet: MachineFleet, openChat: HubChatTarget?) {
    let account = AccountService.shared
    let accountProjects = AccountProjectStore.shared
    let bots = BotsStore.shared
    let gitHub = GitHubAccountConnection.shared
    let userId = account.identity?.userId
    let isInFront = sync.shouldShowProjectHub && openChat == nil
    self.isInFront = isInFront
    scope = HubCardsModel.currentScope(sync: sync)
    // An outside tap (push, widget, Live Activity) is handled even while a chat
    // is open here, because it replaces that chat; an in-app request waits.
    if sync.shouldShowProjectHub, let request = sync.requestedWorkSessionNavigation,
       openChat == nil || request.origin == .external {
      deepLinkKey = [
        request.id,
        String(sync.rosterRevision),
        rosterNavigationCatalogRevisionKey(sync.projects),
        String(describing: sync.connectionState),
      ].joined(separator: "|")
    } else {
      deepLinkKey = nil
    }
    notice = sync.hubNotice
    isCoveredBySheet = sync.hubIsCoveredBySheet
    isCoveredByDrawerOrSettings = sync.settingsPresented || sync.attentionDrawerPresented
    projectOpenFailure = sync.projectOpenFailure
    autoDisconnectNotice = fleet.autoDisconnectNotice
    cloudLaunchRequested = gitHub.pendingHubCloudLaunch
    scoutsLinkId = bots.openRequest?.id

    let showsLive = sync.presentedLink.showsLive
    let presentedState = sync.presentedConnectionState
    hasIdentity = account.identity != nil
    isSignedIn = account.showsSignedIn
    self.showsLive = showsLive
    isUnreachable = presentedState == .disconnected || presentedState == .error
    hasProjects = !sync.projects.isEmpty
    status = hubAccountStatusInputs(
      sync: sync,
      account: account,
      list: accountProjects,
      fleetMachines: fleet.machines,
      // The account list adds a GitHub project with no computer connected.
      canAddProject: showsLive || accountProjects.governsHub
    )
    workspaceRowState = sync.workspaceRowState
    awayMachines = hubAwayMachines(fleet.machines)
    // Scouts live on the account, so the entry shows with or without a machine
    // that has personal chats.
    chatsAvailable = sync.supportsPersonalChats || account.showsSignedIn
    chatsAttentionCount = bots.attentionCount + sync.personalChatSessions.filter {
      $0.archivedAt == nil && ($0.awaitingInput == true || $0.status == "awaiting-input")
    }.count
    activityPresented = sync.attentionDrawerPresented
    cloudLaunchIsReady = gitHub.cloudLaunchReadyAfterConnect && gitHub.state.isConnected
      && AccountCloudStore.shared.account.map { cloudFreeGithubHoldLine($0) == nil } == true
    wakingCloudName = sync.anyWakingCloudMachineName
    cloudWakeFailure = sync.anyCloudWakeFailure.map { CloudWakeFailure(fleetKey: $0.fleetKey, message: $0.message) }
    workspaceCanStoreIcon = sync.supportsProjectIcon
    iconMachineKeys = Set(
      fleet.machines.map(\.machineKey).filter { fleet.connection(for: $0)?.supportsProjectIcon == true }
    )
    // Keyed on the host name (not the address) so a reconnect that drifts the
    // port doesn't drop the person's saved order.
    let host = (sync.hostName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let hostKey = host.isEmpty ? (sync.currentAddress ?? "") : host
    let machineLayoutKey = showsLive && !hostKey.isEmpty ? hostKey : nil
    self.machineLayoutKey = machineLayoutKey
    // The account when the account list decides the projects (one order for
    // every machine), else the machine.
    if accountProjects.governsHub, let owner = accountProjects.activeUserId ?? userId {
      layoutKey = HubLayoutStore.accountKey(userId: owner)
    } else {
      layoutKey = machineLayoutKey
    }

    guard isInFront else {
      cards = nil
      launchRevision = nil
      isSwitchingProject = nil
      activeProject = nil
      rosters = nil
      rosterRequest = nil
      personalChats = nil
      hasForeignLaunches = false
      autoConnect = nil
      return
    }
    cards = CardsKey(
      userId: userId,
      accountRevision: accountProjects.revision,
      accountMachines: account.machines.map { "\($0.machineKey):\($0.deviceId ?? ""):\($0.online)" },
      projects: sync.projects,
      activeProjectId: sync.activeProjectId,
      workspaceLinkKey: sync.workspaceMachineKey,
      workspaceListsWork: sync.workspaceMachineListsWork,
      workspaceShowsWork: sync.workspaceRowState != .off,
      link: sync.presentedLink,
      rosterIsLive: sync.rosterLiveOnConnection,
      dialFailed: !showsLive && (sync.lastError != nil || sync.connectionState == .error)
    )
    launchRevision = sync.chatLaunchRevision
    isSwitchingProject = sync.isProjectSwitching
    activeProject = ActiveProjectKey(
      projectId: sync.activeProjectId,
      workRevision: sync.workProjectionRevision,
      lanesRevision: sync.lanesProjectionRevision
    )
    rosters = RostersKey(
      workspaceRevision: sync.rosterRevision,
      machines: HubFleetMachineTaskToken.tokens(for: fleet.machines),
      restingCloud: fleet.restingCloudMachines
    )

    rosterRequest = RosterRequestKey(connectionState: sync.connectionState, projectIds: sync.projects.map(\.id))
    // Keyed on the host, not on connection or hydration progress: a stable key
    // avoids reads again while normal sync batches flow. It leaves out
    // `personalChatsRevision`, which the read itself moves.
    personalChats = sync.supportsPersonalChats && sync.canInvokeRemoteAction("personalChats.list")
      ? machineLayoutKey ?? "machine"
      : nil
    hasForeignLaunches = showsLive && !sync.foreignChatLaunchRefreshScopes().isEmpty
    autoConnect = AutoConnectKey(
      userId: userId,
      onlineMachines: account.machines.filter(\.online).map(\.machineKey).sorted(),
      connectionState: sync.connectionState,
      fleetCount: fleet.machines.count,
      cloudServerReadFinished: sync.cloudServerReadFinished
    )
  }
}

/// A machine's roster as a rebuild trigger. Avoids deep-comparing thousands of
/// `RemoteRosterChat` structs on every publish while still firing on any
/// connect/disconnect, name/listing change, `rosterRevision` bump, or saved
/// cloud roster change.
struct HubFleetMachineTaskToken: Equatable {
  let machineKey: String
  let name: String
  let state: MachineFleet.MachineState
  let hasLink: Bool
  let connectionIncarnation: UInt64
  let rosterRevision: Int
  /// The computer answered for its roster over this link, even with "nothing
  /// changed": what a hold of the cards waits for.
  let rosterAnswered: Bool
  let usesSavedProjects: Bool
  let listsWork: Bool
  let rowState: MachineRowState
  let isWanted: Bool
  let isParked: Bool
  let isCloud: Bool
  let hostLiveUpdating: SyncHostLiveUpdating?
  /// Populated ONLY for saved/offline/zero-revision cloud rosters so every
  /// saved chat field (including titles) invalidates Hub cards; nil on live
  /// connection-owned rosters which rely on `rosterRevision`.
  let savedProjects: [RemoteRosterProject]?

  static func tokens(for machines: [MachineFleet.Machine]) -> [HubFleetMachineTaskToken] {
    machines.map { machine in
      let needsSavedCompare = machine.usesSavedProjects || machine.rosterRevision == 0
      return HubFleetMachineTaskToken(
        machineKey: machine.machineKey,
        name: machine.name,
        state: machine.state,
        hasLink: machine.hasLink,
        connectionIncarnation: machine.connectionIncarnation,
        rosterRevision: machine.rosterRevision,
        rosterAnswered: machine.rosterAnswered,
        usesSavedProjects: machine.usesSavedProjects,
        listsWork: machine.listsWork,
        rowState: machine.rowState,
        isWanted: machine.isWanted,
        isParked: machine.isParked,
        isCloud: machine.isCloud,
        hostLiveUpdating: machine.hostLiveUpdating,
        savedProjects: needsSavedCompare ? machine.projects : nil
      )
    }
  }
}
