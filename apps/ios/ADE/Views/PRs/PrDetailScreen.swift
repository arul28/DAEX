import OSLog
import SwiftUI
import UIKit

private let prDetailLog = Logger(subsystem: "com.ade.ios", category: "PrDetail")

/// One PR's page. This outer view hears every sync publish and does no more
/// than collect what the page draws (`PrDetailInputs`); the page itself is
/// drawn again only when that, or the PR's own data, changed.
struct PrDetailView: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  let prId: String
  let transitionNamespace: Namespace.ID?
  let availableLanes: [LaneSummary]
  /// The lane another machine holds for this PR, when the workspace owner has
  /// no PR row for it. Its namespaced lane id sends every lane call there.
  let remoteLaneLink: PrRemoteLaneLink?
  let machineContext: PrMachineContext
  /// Called after a lane was made or linked on another machine, so the list
  /// reads that machine again and this screen gets its new link.
  let onRemoteLinksChanged: (@MainActor () async -> Void)?
  /// Shown inside another screen's surface (a chat's PR, in the Duo's tools
  /// pane) rather than pushed: the phone layout at the pane's width, with no
  /// toolbar of its own (the pane sits in the chat's navigation stack, whose
  /// toolbar is the chat's). Its title and ⋯ go to the pane's header row.
  let embedded: Bool
  /// Embedded only: the host's own control beside the ⋯ in the pane header
  /// (the chat's PR watch).
  let embeddedHeaderAccessory: AnyView?
  let onTabChange: ((PrDetailTab) -> Void)?

  @StateObject private var data: PrDetailData
  @StateObject private var place: PrDetailPlace

  init(
    prId: String,
    transitionNamespace: Namespace.ID?,
    requestedRepoOwner: String? = nil,
    requestedRepoName: String? = nil,
    availableLanes: [LaneSummary] = [],
    initialTab: PrDetailTab = .overview,
    remoteLaneLink: PrRemoteLaneLink? = nil,
    machineContext: PrMachineContext = .single,
    onRemoteLinksChanged: (@MainActor () async -> Void)? = nil,
    surface: PrDetailPlace.Surface = .page,
    embedded: Bool = false,
    embeddedHeaderAccessory: AnyView? = nil,
    onTabChange: ((PrDetailTab) -> Void)? = nil
  ) {
    self.prId = prId
    self.transitionNamespace = transitionNamespace
    self.availableLanes = availableLanes
    self.remoteLaneLink = remoteLaneLink
    self.machineContext = machineContext
    self.onRemoteLinksChanged = onRemoteLinksChanged
    self.embedded = embedded
    self.embeddedHeaderAccessory = embeddedHeaderAccessory
    self.onTabChange = onTabChange
    _data = StateObject(wrappedValue: PrDetailData.opening(
      prId: prId,
      requestedRepoOwner: requestedRepoOwner,
      requestedRepoName: requestedRepoName,
      sync: SyncMenuSafePublisher.shared.service
    ))
    _place = StateObject(wrappedValue: PrDetailPlace.opening(
      prId: prId,
      surface: surface,
      tab: initialTab,
      scope: SyncMenuSafePublisher.shared.service.screenScope
    ))
  }

  @State private var steady = SteadyViewHolder<PrDetailPage>()

  var body: some View {
    steady(PrDetailPage(
      inputs: PrDetailInputs(
        sync: syncService,
        data: data,
        availableLanes: availableLanes,
        remoteLaneLink: remoteLaneLink,
        machineContext: machineContext,
        embedded: embedded
      ),
      syncService: syncService,
      data: data,
      place: place,
      onRemoteLinksChanged: onRemoteLinksChanged,
      embeddedHeaderAccessory: embeddedHeaderAccessory
    ))
    .onChange(of: place.tab) { _, tab in onTabChange?(tab) }
  }
}

private struct PrDetailPage: View, Equatable {
  @Environment(\.duoLayout) private var duoLayout
  let inputs: PrDetailInputs
  /// Not observed: what `body` reads from it is in `inputs`.
  let syncService: SyncService
  @ObservedObject var data: PrDetailData
  @ObservedObject var place: PrDetailPlace
  let onRemoteLinksChanged: (@MainActor () async -> Void)?
  let embeddedHeaderAccessory: AnyView?

  nonisolated static func == (lhs: PrDetailPage, rhs: PrDetailPage) -> Bool {
    // The accessory is another screen's view and cannot be compared.
    lhs.inputs == rhs.inputs && lhs.embeddedHeaderAccessory == nil && rhs.embeddedHeaderAccessory == nil
  }

  private var prId: String { data.prId }
  private var availableLanes: [LaneSummary] { inputs.availableLanes }
  private var remoteLaneLink: PrRemoteLaneLink? { inputs.remoteLaneLink }
  private var machineContext: PrMachineContext { inputs.machineContext }
  private var embedded: Bool { inputs.embedded }

  private var pr: PullRequestListItem? { data.pr }
  private var githubItem: GitHubPrListItem? { data.githubItem }
  private var snapshot: PullRequestSnapshot? { data.shownSnapshot }
  private var reviewThreads: [PrReviewThread] { data.reviewThreads }
  private var actionRuns: [PrActionRun] { data.actionRuns }
  private var deployments: [PrDeployment] { data.deployments }
  private var capabilities: PrActionCapabilities? { data.capabilities }
  private var unavailableDetailParts: [String] { data.unavailableDetailParts }
  private var errorMessage: String? { data.errorMessage }
  private var cleanedDescription: String { data.cleanedDescription }
  private var digest: PrConversationDigest { data.digest }
  private var threadsById: [String: PrReviewThread] { data.threadsById }
  private var hasLoadedLiveSidecars: Bool { data.hasLoadedLiveSidecars }
  private var hasAttemptedInitialLoad: Bool { data.hasAttemptedInitialLoad }
  private var isRefreshingSnapshot: Bool { data.isRefreshingSnapshot }
  /// A `reload` is running (see `isAwaitingPrSnapshot`).
  private var detailLoadInFlight: Bool { data.loadsInFlight > 0 }

  @State private var mergeMethod: PrMergeMethodOption = .squash
  /// GitHub rate limited: the brain shows what it read last (`watchGitHubRateLimitNotice`).
  @State private var githubRateLimitNotice: String?
  @State private var cleanupChoice: PrCleanupChoice = .archive
  @State private var cleanupConfirmationPresented = false
  /// Where the lane was as that question opened.
  @State private var cleanupPlace: Result<SyncPlace, Error> = .failure(syncPlaceChangedError)
  @State private var laneLinkItem: GitHubPrListItem?
  @State private var autoMapRequest: PrAutoMapRequest?
  /// Closing a PR from the actions sheet asks first, matching desktop. The
  /// inline merge rail has its own two-tap confirm; this covers the other entry
  /// point, which used to fire the moment the row was tapped.
  @State private var closeConfirmationPresented = false
  @State private var toast: ADEToastMessage?
  @State private var mergeAnywayConfirmationPresented = false
  @State private var stackMergeConfirmationPresented = false
  /// Field diagnostics: this screen's open-to-ready timings.
  @State private var openTiming = ScreenOpenTiming()
  /// On screen rather than covered by a pushed page: the live checks poll
  /// only runs while someone can see it.
  @State private var isOnScreen = false

  /// How often checks are re-read while CI runs and the PR is on screen. A
  /// read is two GitHub calls on the host; CI that is still running after
  /// `liveChecksSlowAfter` is likely queued or stuck, so it is asked less.
  private static let liveChecksInterval: Duration = .seconds(15)
  private static let liveChecksSlowInterval: Duration = .seconds(60)
  private static let liveChecksSlowAfter: Duration = .seconds(600)

  // MARK: - Durable per-control busy keys
  //
  // Detail actions are keyed on the durable `SyncService.prActionsInFlight`
  // registry so their spinners survive a tab switch + remount. Each control gets
  // a distinct key off the route `prId` so spinners are localized to the right
  // button instead of a single global banner.

  /// Main action funnel key (merge/close/reopen/comment/edit/etc.).
  private var detailActionKey: String { "pr-detail:\(prId)" }
  /// In-flight label of the main detail action, if any (durable across tab
  /// switches via the service registry).
  private var detailBusyLabel: String? {
    syncService.prActionLabel(forKey: detailActionKey)
  }
  private var isDetailBusy: Bool { detailBusyLabel != nil }

  /// The computer can be asked now.
  private var isLive: Bool {
    syncService.connectionState == .connected && syncService.projectHostIsLive
  }

  /// The computer as the page shows it: a re-dial on return to the app draws
  /// and enables nothing differently.
  private var showsLive: Bool { inputs.showsLive }

  private var canRunPrActions: Bool {
    showsLive && !isDetailBusy && hasActionablePrId
  }

  private var availableMergeMethods: [PrMergeMethodOption] {
    if let raw = snapshot?.status?.allowedMergeMethods, !raw.isEmpty {
      let allowed = PrMergeMethodOption.allCases.filter { raw.contains($0.rawValue) }
      if !allowed.isEmpty { return allowed }
    }
    return PrMergeMethodOption.allCases
  }

  /// The computer of the PR's lane while it is off. Only genuinely lane-local
  /// actions (rebase/archive) wait for it; GitHub API actions including merge
  /// and update-branch run directly through the connected host.
  private var offlineMachineName: String? {
    currentPr.laneId.isEmpty ? nil : inputs.offlineMachineName
  }

  private var canRunLaneActions: Bool {
    canRunPrActions && offlineMachineName == nil
  }

  private var canOpenCurrentPrInGitHub: Bool {
    !currentPr.githubUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && (capabilities?.canOpenInGithub ?? true)
  }

  private var canUpdateCurrentPrMetadata: Bool {
    canRunPrActions && (capabilities?.canUpdateDescription ?? true)
      && (routedGitHubCoordinates == nil || snapshot?.detail != nil)
  }

  private var shouldShowCloseAction: Bool {
    capabilities?.canClose ?? actionAvailability.showsClose
  }

  private var shouldShowReopenAction: Bool {
    capabilities?.canReopen ?? actionAvailability.showsReopen
  }

  private var canCloseCurrentPr: Bool {
    canRunPrActions && shouldShowCloseAction
  }

  private var closeConfirmationTitle: String {
    prCloseConfirmationTitle(prNumber: displayedPrNumber)
  }

  private var closeConfirmationMessage: String {
    prCloseConfirmationMessage(headBranch: currentPr.headBranch)
  }

  private var canReopenCurrentPr: Bool {
    canRunPrActions && shouldShowReopenAction
  }

  private var routedPrNumber: Int? { data.routedPrNumber }

  private var routedGitHubCoordinates: (repoOwner: String, repoName: String, githubPrNumber: Int)? {
    data.routedGitHubCoordinates
  }

  private var requestedRepoScope: PrDetailRouteScope? { data.requestedRepoScope }

  private var hasPrDetailData: Bool { data.hasPrDetailData }

  private var hasRedirectedRepository: Bool { data.hasRedirectedRepository }

  /// A link that is coming back after a return to the app counts as up: a PR
  /// that is not verified yet must not be offered for a merge meanwhile.
  private var waitingForRouteVerification: Bool {
    data.isWaitingForRouteVerification(syncService, link: syncService.presentedConnectionState)
  }

  private var routedRepository: String? {
    guard let coords = routedGitHubCoordinates else { return nil }
    if let githubItem, hasPrDetailData { return "\(githubItem.repoOwner)/\(githubItem.repoName)" }
    return "\(coords.repoOwner)/\(coords.repoName)"
  }

  /// The id every PR mutation is sent with, or nil when this screen cannot name
  /// a PR to act on at all.
  ///
  /// A PR that ADE holds no local row for still has one: the host resolves the
  /// synthetic `gh:owner/repo#number` form for the project's repository. Merge,
  /// close, reopen, comment, labels, reviewers and re-run are all plain GitHub
  /// calls, so a local lane link is not a precondition for any of them.
  private var actionablePrId: String? {
    guard !waitingForRouteVerification, !hasRedirectedRepository else { return nil }
    if let pr { return pr.id }
    if routedGitHubCoordinates != nil {
      return hasPrDetailData && belongsToProject ? prId : nil
    }
    if let linked = githubItem?.linkedPrId { return linked }
    if let githubItem,
      !githubItem.repoOwner.isEmpty,
      !githubItem.repoName.isEmpty,
      githubItem.githubPrNumber > 0
    {
      return prSyntheticGitHubId(for: githubItem)
    }
    return nil
  }

  private var effectivePrId: String {
    actionablePrId ?? prId
  }

  private var hasActionablePrId: Bool {
    actionablePrId != nil
  }

  /// What is missing can still arrive: a read is running, or the computer is
  /// being dialed (a launch), and the read starts when it answers.
  private var isLoadingMissingParts: Bool {
    !hasAttemptedInitialLoad || isRefreshingSnapshot || detailLoadInFlight
      || inputs.isConnecting || (showsLive && !data.hasAttemptedLiveLoad)
  }

  /// A load that can still bring this PR's detail/description is running.
  private var isAwaitingPrDetail: Bool {
    snapshot?.detail == nil && isLoadingMissingParts
  }

  /// A load that can still bring this PR's merge status is running.
  private var isAwaitingPrStatus: Bool {
    snapshot?.status == nil && isLoadingMissingParts
  }

  /// The merge state comes from `snapshot?.status` only. A partial snapshot
  /// carrying only checks or no snapshot at all would read as "Ready to merge",
  /// so the bar says it is still checking or unavailable until status lands.
  private var mergeStatusPresence: PrMergeStatusPresence {
    if snapshot?.status != nil { return .known }
    return isAwaitingPrStatus ? .checking : .unavailable
  }

  private var descriptionState: PrDescriptionState {
    prResolveDescriptionState(
      hasDetail: snapshot?.detail != nil,
      cleanedDescription: cleanedDescription,
      isLoading: isAwaitingPrDetail,
      isLive: showsLive,
      unavailableParts: unavailableDetailParts,
      errorMessage: errorMessage
    )
  }

  private var filesLoading: Bool {
    (snapshot?.files.isEmpty ?? true) && isLoadingMissingParts
  }

  private var filesUnavailableMessage: String? {
    guard (snapshot?.files.isEmpty ?? true), !filesLoading else { return nil }
    if !showsLive {
      return (snapshot?.detail == nil || currentPr.additions > 0 || currentPr.deletions > 0)
        ? "Connect to your computer to load changed files."
        : nil
    }
    if unavailableDetailParts.contains("files") {
      return "Couldn't load changed files from GitHub."
    }
    if snapshot?.detail == nil || currentPr.additions > 0 || currentPr.deletions > 0 {
      return "Couldn't load changed files."
    }
    return nil
  }

  private var checksLoading: Bool {
    (snapshot?.checks.isEmpty ?? true) && isLoadingMissingParts
  }

  private var checksUnavailableMessage: String? {
    guard (snapshot?.checks.isEmpty ?? true), !checksLoading else { return nil }
    if !showsLive {
      return (snapshot == nil || (snapshot?.status == nil && snapshot?.detail == nil))
        ? "Connect to your computer to load checks."
        : nil
    }
    if unavailableDetailParts.contains("checks") {
      return "Couldn't load checks from GitHub."
    }
    if snapshot == nil
      || (snapshot?.status == nil && snapshot?.detail == nil)
      || (errorMessage != nil && !hasLoadedLiveSidecars)
    {
      return "Couldn't load checks."
    }
    return nil
  }

  private var isLoadingActivity: Bool {
    digest.items.isEmpty && digest.openThreads.isEmpty && isLoadingMissingParts
  }

  private var isAwaitingInitialPrDetail: Bool {
    isLoadingMissingParts && !hasPrDetailData
  }

  private var isPrDetailUnavailable: Bool {
    !isLoadingMissingParts && !hasPrDetailData
  }

  private var unavailablePrLabel: String {
    if let routedRepository, let routedPrNumber { return "\(routedRepository) #\(routedPrNumber)" }
    if let routedPrNumber {
      return "#\(routedPrNumber)"
    }
    return "this pull request"
  }

  private var displayedPrNumber: Int? {
    if let pr { return pr.githubPrNumber }
    if let githubItem { return githubItem.githubPrNumber }
    if let routedPrNumber { return routedPrNumber }
    return nil
  }

  private var currentPr: PullRequestListItem {
    data.shownPr(remoteLaneLink: remoteLaneLink, waitingForRouteVerification: waitingForRouteVerification)
  }

  private var actionAvailability: PrActionAvailability {
    PrActionAvailability(prState: snapshot?.status?.state ?? currentPr.state)
  }

  private var canRerunChecks: Bool {
    capabilities?.canRerunChecks ?? syncService.supportsRemoteAction("prs.rerunChecks")
  }

  private var canAddComment: Bool {
    capabilities?.canComment ?? syncService.supportsRemoteAction("prs.addComment")
  }

  private var unresolvedThreadCount: Int {
    reviewThreads.filter { !$0.isResolved }.count
  }

  private var isCurrentPrDraft: Bool {
    currentPr.state == "draft" || snapshot?.status?.state == "draft" || snapshot?.detail?.isDraft == true
  }

  private var nativeStackMembership: GitHubPrStackMembership? {
    currentPr.stack ?? githubItem?.stack
  }

  /// How many open PRs a merge of this stacked PR covers. An older host does
  /// not send the count; the position is then the upper bound.
  private var stackMergeCount: Int {
    guard let stack = nativeStackMembership else { return 1 }
    if let count = stack.openThroughHere, count > 0 { return count }
    return stack.position
  }


  // The coordinate endpoint returns a GitHub item even for other projects.
  // Its default "repo" scope alone does not authorize mutations or lane links.
  private var belongsToProject: Bool {
    guard githubItem?.scope != "external" else { return false }
    guard routedGitHubCoordinates != nil else { return true }
    guard let repo = syncService.cachedGitHubPullRequestSnapshot()?.repo else { return false }
    return requestedRepoScope?.matches(owner: repo.owner, name: repo.name) == true
  }

  private var canAutoMapCurrentPr: Bool {
    showsLive && !isDetailBusy && syncService.supportsRemoteAction("prs.createLaneFromPrBranch")
      && belongsToProject && hasActionablePrId
      && !currentPr.repoOwner.isEmpty && !currentPr.repoName.isEmpty
      && currentPr.githubPrNumber > 0
  }

  private var canMapCurrentPr: Bool {
    showsLive && !isDetailBusy && githubItem != nil
      && belongsToProject && hasActionablePrId
      && syncService.supportsRemoteAction("prs.linkToLane")
  }

  /// GitHub-style requirement checklist for the merge rail + merge sheet.
  /// Mirrors desktop's `buildMergeChecklist`, driven by the structured
  /// merge-state fields.


  private var displayedState: String {
    isCurrentPrDraft ? "draft" : (snapshot?.status?.state ?? currentPr.state)
  }

  private var laneName: String? {
    guard !currentPr.laneId.isEmpty else { return nil }
    return currentPr.laneName ?? availableLanes.first(where: { $0.id == currentPr.laneId })?.name ?? currentPr.headBranch
  }

  private var stackLabel: String? {
    if let stack = nativeStackMembership { return "Stack \(stack.position) of \(stack.size)" }
    return nil
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.prDetailBody)
    Group {
      // One detail everywhere (desktop's structure); only the chrome around
      // it follows where it is shown.
      if embedded {
        embeddedDetail
      } else {
        unifiedDetail(context: duoLayout.isWide ? .column : .phone)
      }
    }
    .onAppear {
      openTiming.opened()
      isOnScreen = true
    }
    .onDisappear { isOnScreen = false }
    // Live checks: re-read only the checks while some are still running. The
    // key goes nil (and the loop stops) when CI settles, the PR closes, the
    // screen is covered, or the link drops.
    .activeTabTask(id: liveChecksPollKey, inForegroundOnly: true) { _ in
      await pollChecksWhileRunning()
    }
    .activeTabTask(id: rateLimitWatchKey) { _ in
      guard showsLive else {
        githubRateLimitNotice = nil
        return
      }
      guard isOnScreen else { return }
      await watchGitHubRateLimitNotice(syncService) { githubRateLimitNotice = $0 }
    }
    // Reactions and comment edits need to know which account is "you". The
    // PRs list learns it; a PR opened straight from a link asks once.
    .activeTabTask(id: isLive) { isLive in
      guard isLive, syncService.githubWriteLogin == nil,
        syncService.supportsPullRequestReactions || syncService.supportsPullRequestCommentEdit
      else { return }
      _ = try? await syncService.fetchGitHubPullRequestSnapshot(revalidate: false)
    }
    // A bare `ADE-123` in the PR text links only with the workspace's team
    // keys. Work normally reads them; a PR opened first asks once.
    .task(id: syncService.activeProjectId ?? syncService.activeAccountProjectId) {
      await syncService.ensureLinearWorkspaceTeamKeys()
    }
    .onChange(of: snapshot?.detail != nil) { _, loaded in
      if loaded { openTiming.mark("prDetail.snapshot") }
    }
    .onChange(of: hasLoadedLiveSidecars) { _, loaded in
      if loaded { openTiming.mark("prDetail.ready") }
    }
    .adeAnalyticsScreen(.pullRequestDetail)
    .adeToast($toast)
    // `isLive` is in the key so a reconnect reads the detail again. Behind
    // another tab nothing is read; coming back is one more key.
    .activeTabTask(id: "\(syncService.prsProjectionRevision):\(syncService.prsRemoteRevision):\(isLive)") { _ in
      #if DEBUG
      // `duo-work-pr` fixture: the seeded cache is all there is; no host to
      // reload from, and a reload would replace it with "unavailable".
      if WorkRootPreviewFixture.active != nil, data.seededFromWarmCache, hasPrDetailData { return }
      #endif
      // A real `prs_updated` webhook while this detail is mounted bypasses the
      // 25s freshness window (after a brief 250ms burst coalesce) so check
      // completions and review comments land in real time. Record
      // `initialPrsRemoteRevision` synchronously on first entry while advancing
      // `lastObservedPrsRemoteRevision` only after an uncancelled refresh
      // applies, so a webhook during startup or an interrupted reload still
      // requires a newer request (`minRemoteRevision`).
      let currentRemoteRev = syncService.prsRemoteRevision
      if data.initialPrsRemoteRevision == nil {
        data.initialPrsRemoteRevision = currentRemoteRev
      }
      let baselineRev = data.lastObservedPrsRemoteRevision >= 0
        ? data.lastObservedPrsRemoteRevision
        : (data.initialPrsRemoteRevision ?? currentRemoteRev)
      let remoteWebhookArrived = currentRemoteRev != baselineRev
      if remoteWebhookArrived {
        try? await Task.sleep(for: .milliseconds(250))
        guard !Task.isCancelled else { return }
      }
      let needLiveSidecars = remoteWebhookArrived
        || !hasLoadedLiveSidecars
        || snapshot?.detail == nil
        || !syncService.prDetailWarmEntryIsFresh(for: prId, within: PrDetailData.detailFreshnessWindow)
      let didApply = await reload(
        includeLiveSidecars: needLiveSidecars,
        minRemoteRevision: remoteWebhookArrived ? currentRemoteRev : nil
      )
      guard !Task.isCancelled else { return }
      if !remoteWebhookArrived || didApply {
        data.lastObservedPrsRemoteRevision = currentRemoteRev
      }
    }
    .modifier(PrDetailPresentations { self })
  }

  private var rateLimitWatchKey: String { "\(showsLive):\(isOnScreen)" }

  /// The detail inside a pane: its title and ⋯ go to the pane's header row.
  private var embeddedDetail: some View {
    unifiedDetail(context: .pane)
      .duoPaneHeader(status: embeddedStatus) {
        if let embeddedHeaderAccessory { embeddedHeaderAccessory }
        // The PR's actions, at the trailing end of the pane's header row.
        DuoPaneActionMenu(title: "Pull request actions", systemImage: "ellipsis") {
          moreMenuItems
        }
      }
  }

  /// "#1304 · arul28", the pane header's compact line beside "Pull Request"
  /// (state rides as a colored `PrStatePill` with the title directly below).
  private var embeddedStatus: String? {
    guard !isAwaitingInitialPrDetail, !isPrDetailUnavailable else { return nil }
    var parts: [String] = []
    if let number = displayedPrNumber ?? (currentPr.githubPrNumber > 0 ? currentPr.githubPrNumber : nil) {
      parts.append("#\(number)")
    }
    if let author = snapshot?.detail?.author.login ?? githubItem?.author, !author.isEmpty {
      parts.append(author)
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// The sheets and confirmations both layouts present. A modifier so the
  /// body's type stays small enough to type-check quickly.
  ///
  /// It holds a closure, not the page: SwiftUI compares a page with its `==`,
  /// which leaves out its `@State`, and would skip the question that opened.
  fileprivate struct PrDetailPresentations: ViewModifier {
    let page: () -> PrDetailPage

    func body(content: Content) -> some View {
      page().presentations(content)
    }
  }

  fileprivate func presentations<Content: View>(_ content: Content) -> some View {
    content
    .sheet(item: $autoMapRequest) { request in
      PrAutoMapSheet(
        item: request.item,
        machines: machineContext.createMachines,
        canCreate: canAutoMapCurrentPr,
        onCreate: { machine in autoMapCurrentPr(on: machine) },
        onCancel: { autoMapRequest = nil }
      )
      .environmentObject(syncService)
    }
    .sheet(item: $laneLinkItem) { item in
      PrLaneLinkSheet(
        item: item,
        lanes: availableLanes,
        canLink: canMapCurrentPr,
        machineContext: machineContext
      ) { laneId in
        runPrAction(
          "Linking pull request",
          success: "Lane linked",
          action: {
            // A namespaced lane id makes the link on the lane's machine.
            try await syncService.linkPullRequestToLane(
              laneId: laneId,
              prUrlOrNumber: item.githubUrl.isEmpty ? "\(item.githubPrNumber)" : item.githubUrl
            )
          },
          onSuccess: {
            laneLinkItem = nil
            guard isWorkRemoteLaneId(laneId), let onRemoteLinksChanged else { return }
            Task { await onRemoteLinksChanged() }
          }
        )
      } onOpenGitHub: {
        openGitHub(urlString: item.githubUrl)
      }
      .presentationDetents([.large])
      .presentationDragIndicator(.hidden)
      .presentationBackground(.clear)
    }
    .alert(closeConfirmationTitle, isPresented: $closeConfirmationPresented) {
      Button("Close pull request", role: .destructive) { closeCurrentPr() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(closeConfirmationMessage)
    }
    .alert(
      cleanupChoice == .archive ? "Archive this lane?" : "Delete the lane and its branch?",
      isPresented: $cleanupConfirmationPresented
    ) {
      Button(cleanupChoice == .archive ? "Archive lane" : "Delete lane and branch", role: .destructive) {
        Task { await performCleanup() }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      if cleanupChoice == .archive {
        Text("The lane leaves the Lanes list. Its chats stay in history.")
      } else {
        let borrowed = syncService.cloudBorrowedInstances(forLaneId: currentPr.laneId)
        let base = "Deletes the lane's worktree, its local branch and \(currentPr.headBranch.isEmpty ? "the remote branch" : currentPr.headBranch) on GitHub."
        Text(cloudPrependingBorrowedDelete(borrowed, subject: .lane, to: base))
      }
    }
    .alert(
      stackMergeCount > 1 ? "Merge \(stackMergeCount) stacked PRs?" : "Merge this stacked PR?",
      isPresented: $stackMergeConfirmationPresented
    ) {
      ForEach(availableMergeMethods) { method in
        Button(method.title) {
          mergeMethod = method
          mergeCurrentPr()
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(stackMergeCount > 1
        ? "GitHub merges the \(stackMergeCount) open PRs up to #\(currentPr.githubPrNumber) together, or none of them. It checks the branch rules during the merge."
        : "This is the bottom open PR of the stack. GitHub checks the branch rules during the merge.")
    }
    .onChange(of: availableMergeMethods, initial: true) { _, allowed in
      if !allowed.contains(mergeMethod), let first = allowed.first {
        mergeMethod = first
      }
    }
    .alert("Merge anyway?", isPresented: $mergeAnywayConfirmationPresented) {
      ForEach(availableMergeMethods) { method in
        Button(nextStep.mergeAnyway.bypass ? "\(method.title), bypassing rules" : method.title, role: .destructive) {
          mergeMethod = method
          mergeCurrentPr(bypassRules: nextStep.mergeAnyway.bypass)
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      let skips = nextStep.mergeAnyway.skips
      let skipText = skips.isEmpty ? "GitHub merges this PR now." : "Merging now skips: \(skips.joined(separator: ", "))."
      Text(nativeStackMembership != nil && stackMergeCount > 1 && nextStep.mergeAnyway.bypass
        ? "\(skipText) GitHub bypasses rules only for the bottom PR, so \(Brand.name) merges the \(stackMergeCount) PRs one at a time from the bottom."
        : skipText)
    }
    .sheet(item: $place.editor) { sheet in
      editorSheetView(sheet)
    }
  }

  @ViewBuilder
  private func editorSheetView(_ sheet: PrDetailEditorSheet) -> some View {
    let draft = place.editorDraft
    let error = place.editorError
    switch sheet {
    case .title(let title):
      PrSingleLineEditSheet(title: "Edit title", fieldTitle: "Title", initialValue: draft ?? title, error: error, submitTitle: "Save") { value in
        saveEdit(sheet, text: value, label: "Updating PR title", success: "Title updated", show: { $0.title = value }) {
          try await syncService.updatePullRequestTitle(prId: $0, title: value)
        }
      }
      .presentationDetents([.medium])
    case .body(let body):
      PrMultilineEditSheet(title: "Edit description", sectionTitle: "Description", initialValue: draft ?? body, error: error, submitTitle: "Save") { value in
        saveEdit(sheet, text: value, label: "Updating PR description", success: "Description updated", show: { $0.body = value }) {
          try await syncService.updatePullRequestBody(prId: $0, body: value)
        }
      }
    case .labels(let labels):
      PrSingleLineEditSheet(title: "Labels", fieldTitle: "Comma-separated labels", initialValue: draft ?? labels, error: error, submitTitle: "Save") { value in
        let labels = value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        setLabels(labels, sheet: sheet, text: value)
      }
      .presentationDetents([.medium])
    case .reviewers:
      PrSingleLineEditSheet(title: "Request review", fieldTitle: "GitHub logins, comma-separated", initialValue: draft ?? "", error: error, submitTitle: "Request") { value in
        place.editor = nil
        requestReviewers(value) { giveBack(sheet, text: value, error: $0) }
      }
      .presentationDetents([.medium])
    case .comment:
      PrMultilineEditSheet(title: "Comment", sectionTitle: "Comment on the PR", initialValue: draft ?? "", error: error, submitTitle: "Post") { value in
        place.editor = nil
        submitComment(value) { giveBack(sheet, text: value, error: $0) }
      }
      .presentationDetents([.medium, .large])
    case .editComment(let githubId, let source, let body):
      PrMultilineEditSheet(title: "Edit comment", sectionTitle: "Comment", initialValue: draft ?? body, error: error, submitTitle: "Save") { value in
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        saveEdit(sheet, text: value, label: "Saving comment", success: "Comment updated", show: { $0.comments[githubId] = trimmed }) {
          try await syncService.updatePullRequestComment(prId: $0, commentId: githubId, body: trimmed, source: source)
        }
      }
      .presentationDetents([.medium, .large])
    case .review:
      PrSubmitReviewSheet(initialEvent: place.editorReviewEvent, initialBody: draft ?? "", error: error) { event, body in
        place.editor = nil
        submitReview(event, body) { giveBack(sheet, text: body ?? "", event: event, error: $0) }
      }
      .presentationDetents([.medium, .large])
    }
  }

  /// Creating a lane names its machine first when there is more than one.
  private func presentCreateLane() {
    if machineContext.createMachines.count > 1, let githubItem {
      autoMapRequest = PrAutoMapRequest(item: githubItem)
    } else {
      autoMapCurrentPr(on: machineContext.createMachines.first)
    }
  }

  // MARK: - ⋯ menu

  @ViewBuilder
  private var moreMenuItems: some View {
    let state = displayedState
    let isOpen = state == "open" || state == "draft"
    let step = nextStep
    let canDraft = canRunPrActions && syncService.supportsRemoteAction("prs.setDraft")
    let canAutoMerge = canRunPrActions && syncService.supportsRemoteAction("prs.setAutoMerge")
      if let offlineMachineName {
        Section { Text(prMachineOfflineMessage(offlineMachineName)) }
      }
      if isOpen {
        Section {
          Button { place.edit(.comment) } label: { Label("Comment", systemImage: "text.bubble") }
            .disabled(!canRunPrActions || !canAddComment)
          Button { place.edit(.review) } label: { Label("Review…", systemImage: "checkmark.bubble") }
            .disabled(!canRunPrActions)
          Button { place.edit(.reviewers) } label: { Label("Request review…", systemImage: "person.badge.plus") }
            .disabled(!canRunPrActions)
        }
        Section {
          if state == "draft" {
            Button { runNextStep(.readyForReview) } label: { Label("Ready for review", systemImage: "checkmark.circle") }
              .disabled(!canDraft)
          } else {
            Button {
              runPrAction("Converting to draft", success: "Converted to draft") { try await syncService.setPullRequestDraft(prId: effectivePrId, draft: true) }
            } label: { Label("Convert to draft", systemImage: "doc.badge.ellipsis") }
              .disabled(!canDraft)
            if snapshot?.status?.autoMergeEnabled == true {
              Button { runNextStep(.disableAutoMerge) } label: { Label("Turn off auto-merge", systemImage: "arrow.triangle.merge") }
                .disabled(!canAutoMerge)
            } else if snapshot?.status?.autoMergeAllowed != false {
              Button { runNextStep(.enableAutoMerge) } label: { Label("Enable auto-merge", systemImage: "arrow.triangle.merge") }
                .disabled(!canAutoMerge)
            }
          }
          // GitHub bypasses rules for a stack only from its bottom open PR; above
          // it a current host merges the covered PRs one at a time, each bypassing.
          if step.mergeAnyway.visible && !step.mergeAnyway.blocked
            && (nativeStackMembership == nil || stackMergeCount == 1 || syncService.supportsStackLayeredBypass) {
            Button(role: step.mergeAnyway.bypass ? .destructive : nil) {
              mergeAnywayConfirmationPresented = true
            } label: {
              Label(step.mergeAnyway.bypass ? "Bypass rules and merge…" : "Merge anyway…", systemImage: "arrow.triangle.merge")
            }
            .disabled(!canRunPrActions)
          }
          if canRerunChecks {
            Button { rerunChecks() } label: { Label("Re-run checks", systemImage: "arrow.clockwise") }
              .disabled(!canRunPrActions)
          }
          if !currentPr.laneId.isEmpty {
            Button { triggerRebase() } label: { Label("Rebase lane", systemImage: "arrow.triangle.2.circlepath") }
              .disabled(!canRunLaneActions)
          }
        }
      }
      Section {
        if currentPr.laneId.isEmpty {
          if canAutoMapCurrentPr && githubItem != nil {
            Button(action: presentCreateLane) { Label("Create lane from branch", systemImage: "plus.square.on.square") }
          }
          if canMapCurrentPr {
            Button { if let githubItem { laneLinkItem = githubItem } } label: { Label("Link a lane…", systemImage: "link") }
          }
        } else {
          Button(action: openCurrentLane) { Label("Open lane", systemImage: "arrow.triangle.branch") }
          if !isOpen {
            Button {
              askCleanup(.archive)
            } label: { Label("Archive lane…", systemImage: "archivebox") }
            // The account archives a cloud lane that nothing runs for now.
            .disabled(!canRunLaneActions && !syncService.accountArchives(currentPr.laneId))
          }
        }
      }
      Section {
        Button { place.edit(.title(currentPr.title)) } label: { Label("Edit title", systemImage: "pencil") }
          .disabled(!canUpdateCurrentPrMetadata)
        Button { place.edit(.body(snapshot?.detail?.body ?? "")) } label: { Label("Edit description", systemImage: "text.alignleft") }
          .disabled(!canUpdateCurrentPrMetadata)
        Button {
          place.edit(.labels(snapshot?.detail?.labels.map(\.name).joined(separator: ", ") ?? ""))
        } label: { Label("Labels…", systemImage: "tag") }
          .disabled(!canUpdateCurrentPrMetadata)
      }
      Section {
        Button { openGitHub(urlString: currentPr.githubUrl) } label: { Label("Open in GitHub", systemImage: "arrow.up.right.square") }
          .disabled(!canOpenCurrentPrInGitHub)
        Button { copy(currentPr.githubUrl, "Link copied") } label: { Label("Copy link", systemImage: "link") }
          .disabled(currentPr.githubUrl.isEmpty)
        ADEMenu {
          Button { copy("#\(currentPr.githubPrNumber)", "PR number copied") } label: { Label("PR number", systemImage: "number") }
          Button { copy(currentPr.headBranch, "Branch copied") } label: { Label("Branch name", systemImage: "arrow.triangle.branch") }
            .disabled(currentPr.headBranch.isEmpty)
          Button {
            copy("gh pr checkout \(currentPr.githubPrNumber) --repo \(currentPr.repoOwner)/\(currentPr.repoName)", "Checkout command copied")
          } label: { Label("Checkout command", systemImage: "terminal") }
          Button {
            copy(LaneDeeplinkHelpers.prLink(
              repoOwner: currentPr.repoOwner,
              repoName: currentPr.repoName,
              number: currentPr.githubPrNumber,
              ownership: currentPr.laneId.isEmpty
                ? syncService.deeplinkOwnership()
                : syncService.laneDeeplinkTarget(laneId: currentPr.laneId).ownership
            ), "\(Brand.name) link copied")
          } label: { Label("\(Brand.name) link", systemImage: "link.badge.plus") }
            .disabled(currentPr.repoOwner.isEmpty || currentPr.repoName.isEmpty)
        } label: {
          Label("Copy…", systemImage: "doc.on.doc")
        }
        Button { Task { await reload(refreshRemote: true) } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
      }
      if shouldShowCloseAction || shouldShowReopenAction {
        Section {
          if shouldShowCloseAction {
            Button(role: .destructive) { closeConfirmationPresented = true } label: { Label("Close pull request…", systemImage: "xmark.circle") }
              .disabled(!canCloseCurrentPr)
          } else if shouldShowReopenAction {
            Button { reopenCurrentPr() } label: { Label("Reopen", systemImage: "arrow.uturn.backward.circle") }
              .disabled(!canReopenCurrentPr)
          }
        }
      }
  }

  private func copy(_ value: String, _ message: String) {
    UIPasteboard.general.string = value
    ADEHaptics.success()
    toast = ADEToastMessage(text: message)
  }

  // MARK: - Next step (desktop Merge card parity)

  /// Counted the way the Checks tab sorts them (`prChecksSummaryStats`), so
  /// the bar and the tab never disagree on what failed.
  private var checkCounts: (failing: Int, pending: Int, passing: Int) {
    let stats = prChecksSummaryStats(checks: snapshot?.checks ?? [], overallChecksStatus: nil)
    return (stats.fail, stats.pending, stats.pass)
  }

  private var nextStep: PrNextStep {
    let status = snapshot?.status
    let counts = checkCounts
    return PrNextStep.resolve(PrNextStepInput(
      state: isCurrentPrDraft ? "draft" : (status?.state ?? currentPr.state),
      mergeStateStatus: status?.mergeStateStatus,
      mergeConflicts: status?.mergeConflicts ?? false,
      behindBaseBy: status?.behindBaseBy,
      mergeabilityComputing: status?.mergeabilityComputing ?? false,
      checksStatus: status?.checksStatus ?? currentPr.checksStatus,
      failingChecks: counts.failing,
      pendingChecks: counts.pending,
      passingChecks: counts.passing,
      reviewDecision: status?.reviewDecision,
      approvalsCount: status?.approvalsCount,
      requiredApprovals: status?.requiredApprovals,
      changesRequestedBy: prChangesRequestedBy(snapshot?.reviews ?? []),
      unresolvedThreads: unresolvedThreadCount,
      canBypass: status?.canBypass,
      autoMergeAllowed: status?.autoMergeAllowed,
      autoMergeEnabled: status?.autoMergeEnabled ?? false,
      autoMergeMethod: status?.autoMergeMethod,
      baseBranch: currentPr.baseBranch
    ))
  }

  private func nextStepLabel(_ action: PrNextStepAction) -> String {
    switch action {
    case .deleteBranch: return deletesCloudLane ? "Delete lane" : "Delete branch"
    case .reopen: return "Reopen"
    case .readyForReview: return "Ready for review"
    case .resolveConflicts: return currentPr.laneId.isEmpty ? "Resolve on GitHub" : "Rebase lane"
    case .updateBranch: return "Update branch"
    case .fixChecks: return "Open checks"
    case .rerunChecks: return "Re-run checks"
    case .addressFeedback: return "Show feedback"
    case .enableAutoMerge: return "Enable auto-merge"
    case .disableAutoMerge: return "Turn off auto-merge"
    case .requestReview: return "Request review"
    case .fixThreads: return "Show open threads"
    case .merge: return "Merge…"
    }
  }

  /// The PR's lane lives on its own ADE Cloud computer: its delete goes
  /// through the account, computer and all, with no wake. Nothing then runs
  /// git for it, so its branch on GitHub stays.
  private var deletesCloudLane: Bool {
    !currentPr.laneId.isEmpty && cloudLaneDeleteTarget(laneId: currentPr.laneId, laneName: currentPr.headBranch, sync: syncService) != nil
  }

  private func nextStepAvailable(_ action: PrNextStepAction) -> Bool {
    switch action {
    case .readyForReview: return canRunPrActions && syncService.supportsRemoteAction("prs.setDraft")
    case .enableAutoMerge, .disableAutoMerge: return canRunPrActions && syncService.supportsRemoteAction("prs.setAutoMerge")
    case .updateBranch:
      return (canRunLaneActions && !currentPr.laneId.isEmpty)
        || (canRunPrActions && syncService.supportsRemoteAction("prs.updateBranch"))
    case .resolveConflicts: return offlineMachineName == nil || currentPr.laneId.isEmpty
    case .rerunChecks: return canRerunChecks
    case .merge: return canRunPrActions && (capabilities?.canMerge ?? actionAvailability.mergeEnabled)
    case .reopen: return canRunPrActions && shouldShowReopenAction
    case .deleteBranch: return !currentPr.laneId.isEmpty && !waitingForRouteVerification && offlineMachineName == nil
    default: return true
    }
  }

  private func runNextStep(_ action: PrNextStepAction) {
    switch action {
    case .merge:
      mergeCurrentPr()
    case .deleteBranch:
      // A lane on its own ADE Cloud computer is deleted from the account,
      // computer and all, with no wake; a host delete would leave it running.
      if let target = cloudLaneDeleteTarget(laneId: currentPr.laneId, laneName: currentPr.laneName ?? currentPr.headBranch, sync: syncService, onDeleted: {
        await reload(refreshRemote: true)
      }) {
        CloudLaneActions.shared.delete(target)
        return
      }
      askCleanup(.deleteBranch)
    case .reopen: reopenCurrentPr()
    case .readyForReview:
      runPrAction("Marking ready for review", success: "Ready for review") { try await syncService.setPullRequestDraft(prId: effectivePrId, draft: false) }
    case .enableAutoMerge:
      runPrAction("Enabling auto-merge", success: "Auto-merge on") { try await syncService.setPullRequestAutoMerge(prId: effectivePrId, enabled: true, method: mergeMethod.rawValue) }
    case .disableAutoMerge:
      runPrAction("Turning off auto-merge", success: "Auto-merge off") { try await syncService.setPullRequestAutoMerge(prId: effectivePrId, enabled: false) }
    case .updateBranch:
      if canRunLaneActions && !currentPr.laneId.isEmpty {
        triggerRebase()
      } else {
        let expectedSha = snapshot?.status?.headSha
        runPrAction("Updating branch", success: "Branch updated with base") {
          try await syncService.updatePullRequestBranch(prId: effectivePrId, strategy: "merge", expectedHeadSha: expectedSha)
        }
      }
    case .resolveConflicts:
      if currentPr.laneId.isEmpty { openGitHub(urlString: "\(currentPr.githubUrl)/conflicts") } else { triggerRebase() }
    case .fixChecks: place.tab = .checks
    case .rerunChecks: rerunChecks()
    case .addressFeedback, .fixThreads: place.tab = .overview
    case .requestReview: place.edit(.reviewers)
    }
  }

  @MainActor
  private func triggerRebase() {
    guard !currentPr.laneId.isEmpty else {
      toast = ADEToastMessage(text: "This PR has no lane to rebase.", kind: .info)
      return
    }
    runPrAction("Starting rebase", success: "Rebase started") {
      try await syncService.startLaneRebase(laneId: currentPr.laneId)
    }
  }

  // MARK: - Data loading

  private func resolvedGitHubCoordinates(
    pr: PullRequestListItem?,
    githubItem: GitHubPrListItem?,
    routeCoordinates: (repoOwner: String, repoName: String, githubPrNumber: Int)?
  ) -> (repoOwner: String, repoName: String, githubPrNumber: Int)? {
    if let routeCoordinates { return routeCoordinates }
    if let pr, !pr.repoOwner.isEmpty, !pr.repoName.isEmpty, pr.githubPrNumber > 0 {
      return (pr.repoOwner, pr.repoName, pr.githubPrNumber)
    }
    if let githubItem, !githubItem.repoOwner.isEmpty, !githubItem.repoName.isEmpty, githubItem.githubPrNumber > 0 {
      return (githubItem.repoOwner, githubItem.repoName, githubItem.githubPrNumber)
    }
    if let owner = requestedRepoScope?.repoOwner,
      let name = requestedRepoScope?.repoName,
      let number = routedPrNumber,
      number > 0
    {
      return (owner, name, number)
    }
    return nil
  }

  /// Legacy host fallback when the connected desktop predates `prs.getMobileGithubDetail`.
  /// Fetches every snapshot part and sidecar by PR row id, recording failures in
  /// `unavailableDetailParts` instead of turning errors into silent empty lists.
  @MainActor
  private func loadLegacyRowBasedDetail(sidecarPrId: String, snapshotPrId: String?) async -> Bool {
    let previous = data.snapshot
    final class CancellationBox: @unchecked Sendable {
      private let lock = NSLock()
      private var handlers: [() -> Void] = []
      private var cancelled = false

      func add(_ handler: @escaping () -> Void) {
        lock.lock()
        let shouldCancelNow = cancelled
        if !shouldCancelNow { handlers.append(handler) }
        lock.unlock()
        if shouldCancelNow { handler() }
      }

      func cancelAll() {
        lock.lock()
        cancelled = true
        let list = handlers
        handlers.removeAll()
        lock.unlock()
        list.forEach { $0() }
      }
    }
    let cancelBox = CancellationBox()
    func fetch<T>(_ action: String, enabled: Bool = true, _ work: @escaping () async throws -> T) -> Task<Result<T, Error>, Never>? {
      guard enabled, syncService.supportsRemoteAction(action) else { return nil }
      let task = Task<Result<T, Error>, Never> {
        do { return .success(try await work()) }
        catch { return .failure(error) }
      }
      cancelBox.add { task.cancel() }
      return task
    }

    return await withTaskCancellationHandler {
      // Always query individual status/checks/reviews/comments endpoints rather
      // than `prs.getDetailBundle`: the bundle settles sub-failures into empty
      // arrays without reporting which parts failed, which would wipe cached rows.
      let detailTask = fetch("prs.getDetail") { try await syncService.fetchPullRequestDetail(prId: sidecarPrId) }
      let filesTask = fetch("prs.getFiles") { try await syncService.fetchPullRequestFiles(prId: sidecarPrId) }
      let statusTask = fetch("prs.getStatus") { try await syncService.fetchPullRequestStatus(prId: sidecarPrId) }
      let checksTask = fetch("prs.getChecks") { try await syncService.fetchPullRequestChecks(prId: sidecarPrId) }
      let reviewsTask = fetch("prs.getReviews") { try await syncService.fetchPullRequestReviews(prId: sidecarPrId) }
      let commentsTask = fetch("prs.getComments") { try await syncService.fetchPullRequestComments(prId: sidecarPrId) }
      let commitsTask = fetch("prs.getCommits") { try await syncService.fetchPullRequestCommits(prId: sidecarPrId) }
      let reviewThreadsTask = fetch("prs.getReviewThreads") { try await syncService.fetchPullRequestReviewThreads(prId: sidecarPrId) }
      let actionRunsTask = fetch("prs.getActionRuns") { try await syncService.fetchPullRequestActionRuns(prId: sidecarPrId) }
      let activityTask = fetch("prs.getActivity") { try await syncService.fetchPullRequestActivity(prId: sidecarPrId) }
      let deploymentsTask = fetch("prs.getDeployments") { try await syncService.fetchPullRequestDeployments(prId: sidecarPrId) }
      let capabilitiesTask = fetch("prs.getMobileSnapshot") { try await syncService.fetchPrMobileSnapshot().capabilities[sidecarPrId] }

      var unavailable: [String] = []
      var succeededPrimaryParts = 0
      var populatedParts: Set<String> = []
      for part in ["checks", "reviews", "comments", "files"] where previous?.hasPopulatedArrayPart(part) == true {
        populatedParts.insert(part)
      }
      var nextDetail = previous?.detail
      var nextFiles = previous?.files ?? []
      var nextStatus = previous?.status
      var nextChecks = previous?.checks ?? []
      var nextReviews = previous?.reviews ?? []
      var nextComments = previous?.comments ?? []
      var nextCommits = previous?.commits

      func noteFailure(_ part: String, _ error: Error) {
        unavailable.append(part)
        prDetailLog.warning("legacy PR detail part '\(part, privacy: .public)' failed: \(error.localizedDescription, privacy: .public)")
      }

      if let detailTask {
        switch await detailTask.value {
        case .success(let value): nextDetail = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("detail", error)
        }
      }
      if let filesTask {
        switch await filesTask.value {
        case .success(let value):
          nextFiles = value
          populatedParts.insert("files")
          succeededPrimaryParts += 1
        case .failure(let error): noteFailure("files", error)
        }
      }
      if let statusTask {
        switch await statusTask.value {
        case .success(let value): nextStatus = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("status", error)
        }
      }
      if let checksTask {
        switch await checksTask.value {
        case .success(let value):
          nextChecks = value
          populatedParts.insert("checks")
          succeededPrimaryParts += 1
        case .failure(let error): noteFailure("checks", error)
        }
      }
      if let reviewsTask {
        switch await reviewsTask.value {
        case .success(let value):
          nextReviews = value
          populatedParts.insert("reviews")
          succeededPrimaryParts += 1
        case .failure(let error): noteFailure("reviews", error)
        }
      }
      if let commentsTask {
        switch await commentsTask.value {
        case .success(let value):
          nextComments = value
          populatedParts.insert("comments")
          succeededPrimaryParts += 1
        case .failure(let error): noteFailure("comments", error)
        }
      }
      if let commitsTask {
        switch await commitsTask.value {
        case .success(let value): nextCommits = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("commits", error)
        }
      }
      var nextReviewThreads: [PrReviewThread]?
      var nextActionRuns: [PrActionRun]?
      var nextActivityEvents: [PrActivityEvent]?
      var nextDeployments: [PrDeployment]?
      var nextCapabilities: PrActionCapabilities?

      if let reviewThreadsTask {
        switch await reviewThreadsTask.value {
        case .success(let value): nextReviewThreads = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("review_threads", error)
        }
      }
      if let actionRunsTask {
        switch await actionRunsTask.value {
        case .success(let value): nextActionRuns = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("action_runs", error)
        }
      }
      if let activityTask {
        switch await activityTask.value {
        case .success(let value): nextActivityEvents = value; succeededPrimaryParts += 1
        case .failure(let error): noteFailure("activity", error)
        }
      }
      if let deploymentsTask {
        switch await deploymentsTask.value {
        case .success(let value): nextDeployments = value
        case .failure(let error):
          prDetailLog.warning("PR deployments fetch failed: \(error.localizedDescription, privacy: .public)")
        }
      }
      if let capabilitiesTask {
        switch await capabilitiesTask.value {
        case .success(let value):
          if let value { nextCapabilities = value }
        case .failure(let error):
          prDetailLog.warning("PR capabilities fetch failed: \(error.localizedDescription, privacy: .public)")
        }
      }

      guard !Task.isCancelled else { return false }
      let merged = PullRequestSnapshot(
        detail: nextDetail,
        status: nextStatus,
        checks: nextChecks,
        reviews: nextReviews,
        comments: nextComments,
        files: nextFiles,
        commits: nextCommits,
        populatedArrayParts: populatedParts
      )
      if let nextReviewThreads { data.reviewThreads = nextReviewThreads }
      if let nextActionRuns { data.actionRuns = nextActionRuns }
      if let nextActivityEvents { data.activityEvents = nextActivityEvents }
      if let nextDeployments { data.deployments = nextDeployments }
      if let nextCapabilities { data.capabilities = nextCapabilities }
      if merged.detail != nil || merged.status != nil || !merged.checks.isEmpty || !merged.files.isEmpty || !merged.reviews.isEmpty || !merged.comments.isEmpty || !populatedParts.isEmpty {
        data.snapshot = merged
        if !unavailable.contains("status") { data.checksAreNewerThanStatus = false }
        data.derive()
        if let snapshotPrId {
          await syncService.savePullRequestSnapshotCache(prId: snapshotPrId, snapshot: merged)
          guard !Task.isCancelled else { return false }
        }
      }
      data.unavailableDetailParts = unavailable
      return succeededPrimaryParts > 0 || merged.detail != nil
    } onCancel: {
      cancelBox.cancelAll()
    }
  }

  /// `afterChange`: something was just saved on GitHub, so an answer asked for
  /// before now is too old and a new one is asked for.
  @MainActor
  @discardableResult
  private func reload(
    refreshRemote: Bool = false,
    includeLiveSidecars: Bool? = nil,
    minRemoteRevision: Int? = nil,
    afterChange: Bool = false
  ) async -> Bool {
    data.loadsInFlight += 1
    defer { data.loadsInFlight -= 1 }
    let startedLive = isLive
    let requestedPrNumber = routedPrNumber
    let routeCoordinates = routedGitHubCoordinates
    // A refresh the person asked for waits for a link that is coming back.
    let shouldFetchLiveSidecars = (refreshRemote ? showsLive : isLive)
      && (includeLiveSidecars ?? (refreshRemote || requestedPrNumber != nil))
    var liveLoadSucceeded = false
    var verifiedGitHubId: String?
    let earlierReads = data.readsStarted
    defer {
      if afterChange, !liveLoadSucceeded { data.refuseReads(upTo: earlierReads) }
    }

    do {
      var refreshError: Error?
      if refreshRemote, routeCoordinates == nil {
        do {
          if requestedPrNumber == nil {
            try await syncService.refreshPullRequestSnapshots(prId: effectivePrId)
          } else {
            try await syncService.refreshPullRequestSnapshots()
          }
        } catch is CancellationError {
          return false
        } catch {
          refreshError = error
        }
      }
      let listItems = try await syncService.fetchPullRequestListItems()
      guard !Task.isCancelled else { return false }
      var fallbackGitHubItem: GitHubPrListItem? = githubItem
      if shouldFetchLiveSidecars && requestedPrNumber != nil && routeCoordinates == nil {
        if fallbackGitHubItem == nil {
          fallbackGitHubItem = await fetchGitHubFallbackItem(requestedPrNumber: requestedPrNumber)
        }
      }

      let linkedRow = prDetailRouteListItem(
        from: listItems,
        prId: prId,
        requestedPrNumber: requestedPrNumber,
        githubItem: fallbackGitHubItem,
        requestedRepoOwner: requestedRepoScope?.repoOwner,
        requestedRepoName: requestedRepoScope?.repoName
      )
      // A row already drawn stays drawn while the route is verified: it can
      // act on nothing until then (`actionablePrId`), and taking it away moved
      // the page's lane line out and back on every connect.
      let awaitsVerification = data.isWaitingForRouteVerification(syncService)
      let shownRow = hasRedirectedRepository || (awaitsVerification && pr == nil) ? nil : linkedRow
      let snapshotPrId = linkedRow?.id ?? (requestedPrNumber == nil ? prId : nil)

      if let snapshotPrId, shownRow != nil || routeCoordinates == nil {
        let localSnapshot = try await syncService.fetchPullRequestSnapshot(prId: snapshotPrId)
        guard !Task.isCancelled else { return false }
        let merged = prMergeLocalPullRequestSnapshot(local: localSnapshot, current: data.snapshot)
        if data.snapshot != merged { data.snapshot = merged }
      }
      if data.pr != shownRow { data.pr = shownRow }
      if shownRow != nil, githubItem != nil { data.githubItem = nil }
      // The saved copy is drawn now, not after the network's answer.
      data.derive()

      // Fall back to the repo-scoped GitHub snapshot when the PR isn't in the
      // lane-PR list. This keeps the hero card from collapsing into
      // "Pull request / @unknown" placeholders without resurrecting legacy
      // cross-repo snapshot items.
      if pr == nil && shouldFetchLiveSidecars && routeCoordinates == nil {
        if fallbackGitHubItem == nil {
          fallbackGitHubItem = await fetchGitHubFallbackItem(requestedPrNumber: requestedPrNumber)
        }
        data.githubItem = fallbackGitHubItem
        data.derive()
      }

      let coords = resolvedGitHubCoordinates(
        pr: pr,
        githubItem: githubItem ?? fallbackGitHubItem,
        routeCoordinates: routeCoordinates
      )
      // Only a row checked against the requested repository can replace a
      // coordinate route. A cached link can belong to a different project.
      let sidecarPrId = snapshotPrId ?? (routeCoordinates == nil ? githubItem?.linkedPrId : nil) ?? prId

      if shouldFetchLiveSidecars {
        if let coords, syncService.supportsRemoteAction("prs.getMobileGithubDetail") {
          // Single host round-trip for both mapped and unmapped PRs: fetches
          // description, files, commits, status, checks, reviews, comments,
          // review threads, action runs, and activity even when the host's
          // `pull_request_snapshots` row is missing or only holds partial checks.
          let deploymentsTask: Task<Result<[PrDeployment], Error>, Never>? = (linkedRow != nil && syncService.supportsRemoteAction("prs.getDeployments"))
            ? Task<Result<[PrDeployment], Error>, Never> {
              do { return .success(try await syncService.fetchPullRequestDeployments(prId: sidecarPrId)) }
              catch { return .failure(error) }
            }
            : nil
          let capabilitiesTask: Task<Result<PrActionCapabilities?, Error>, Never>? = linkedRow != nil
            ? Task<Result<PrActionCapabilities?, Error>, Never> {
              do { return .success(try await syncService.fetchPrMobileSnapshot().capabilities[sidecarPrId]) }
              catch { return .failure(error) }
            }
            : nil
          defer {
            deploymentsTask?.cancel()
            capabilitiesTask?.cancel()
          }

          let read = data.startRead()
          let mobileDetail = try await syncService.fetchPrMobileGithubDetail(
            repoOwner: coords.repoOwner,
            repoName: coords.repoName,
            githubPrNumber: coords.githubPrNumber,
            // No running request can have this revision, so none is joined.
            minRemoteRevision: afterChange ? .max : minRemoteRevision
          )
          guard !Task.isCancelled else { return false }
          guard data.isNewestAnswer(read) else { return data.showsAnswer(after: read) }
          let unavailable = Set(mobileDetail.unavailableParts)
          let merged = prMergeMobileGithubSnapshot(
            incoming: mobileDetail.snapshot,
            previous: data.snapshot,
            unavailableParts: mobileDetail.unavailableParts
          )
          verifiedGitHubId = prSyntheticGitHubId(for: mobileDetail.item)
          if routeCoordinates != nil {
            data.pr = data.matchesRoute(mobileDetail.item) ? linkedRow : nil
          }
          if pr == nil {
            var item = mobileDetail.item
            if githubItem?.scope == "external" { item.scope = "external" }
            data.githubItem = item
          } else {
            data.githubItem = nil
          }
          data.snapshot = merged
          if !unavailable.contains("status") { data.checksAreNewerThanStatus = false }
          if !unavailable.contains("review_threads") {
            data.reviewThreads = mobileDetail.reviewThreads
          }
          if !unavailable.contains("action_runs") {
            data.actionRuns = mobileDetail.actionRuns
          }
          if !unavailable.contains("activity") {
            data.activityEvents = mobileDetail.activity
          }
          data.unavailableDetailParts = mobileDetail.unavailableParts
          data.derive()

          if let snapshotPrId, !hasRedirectedRepository {
            await syncService.savePullRequestSnapshotCache(prId: snapshotPrId, snapshot: merged)
          }
          if hasRedirectedRepository {
            data.deployments = []
            data.capabilities = nil
          }
          if let deploymentsTask, pr != nil {
            switch await deploymentsTask.value {
            case .success(let freshDeployments): data.deployments = freshDeployments
            case .failure(let error):
              prDetailLog.warning("PR deployments fetch failed: \(error.localizedDescription, privacy: .public)")
            }
          }
          if let capabilitiesTask, pr != nil {
            switch await capabilitiesTask.value {
            case .success(let freshCapabilities):
              if let freshCapabilities { data.capabilities = freshCapabilities }
            case .failure(let error):
              prDetailLog.warning("PR capabilities fetch failed: \(error.localizedDescription, privacy: .public)")
            }
          }
          liveLoadSucceeded = true
        } else {
          // Legacy host without `prs.getMobileGithubDetail`: fetch row-based
          // detail, files, status/checks/reviews/comments, commits and sidecars.
          if let snapshotPrId, !refreshRemote, !data.didRequestSnapshotOnDemand,
            snapshot == nil || snapshot?.detail == nil || snapshot?.files.isEmpty == true
          {
            data.didRequestSnapshotOnDemand = true
            data.isRefreshingSnapshot = true
            defer { data.isRefreshingSnapshot = false }
            if (try? await syncService.refreshPullRequestSnapshots(prId: snapshotPrId)) != nil,
              let fresh = try await syncService.fetchPullRequestSnapshot(prId: snapshotPrId)
            {
              data.snapshot = prMergeLocalPullRequestSnapshot(local: fresh, current: data.snapshot)
              data.derive()
            }
          }
          liveLoadSucceeded = await loadLegacyRowBasedDetail(sidecarPrId: sidecarPrId, snapshotPrId: snapshotPrId)
        }
      } else if !showsLive {
        if !data.unavailableDetailParts.isEmpty { data.unavailableDetailParts = [] }
      }
      let refreshFailure = refreshError?.localizedDescription
      if data.errorMessage != refreshFailure { data.errorMessage = refreshFailure }
    } catch is CancellationError {
      return false
    } catch {
      guard !Task.isCancelled else { return false }
      data.errorMessage = error.localizedDescription
    }

    guard !Task.isCancelled else { return false }
    data.derive()

    if liveLoadSucceeded {
      if !hasLoadedLiveSidecars { data.hasLoadedLiveSidecars = true }
      // Persist a warm entry once a live load settles so re-opening the PR
      // (or re-entering the tab) renders immediately while the freshness gate
      // decides whether to refetch.
      syncService.storePrDetailWarmEntry(data.warmEntry(verifiedGitHubId: verifiedGitHubId), for: prId)
    }
    if startedLive, !data.hasAttemptedLiveLoad { data.hasAttemptedLiveLoad = true }
    if !hasAttemptedInitialLoad { data.hasAttemptedInitialLoad = true }
    return liveLoadSucceeded
  }

  // MARK: - Live checks

  /// Whether any check on the PR is still queued or running.
  private var checksAreRunning: Bool {
    prChecksSummaryStats(
      checks: snapshot?.checks ?? [],
      overallChecksStatus: snapshot?.status?.checksStatus ?? currentPr.checksStatus
    ).pending > 0
  }

  /// Non-nil only while the poll should run; it names the PR so a different
  /// PR in the same view starts its own loop.
  private var liveChecksPollKey: String? {
    let state = displayedState
    guard isLive, isOnScreen,
      state == "open" || state == "draft",
      hasAttemptedInitialLoad, checksAreRunning,
      liveChecksTarget != nil
    else { return nil }
    return effectivePrId
  }

  private enum LiveChecksTarget {
    case row(String)
    case github(repoOwner: String, repoName: String, githubPrNumber: Int)
  }

  /// A PR with a row on the host is read by id; one the host knows only from
  /// GitHub is read by its coordinates, the way its detail was.
  private var liveChecksTarget: LiveChecksTarget? {
    if let pr { return .row(pr.id) }
    if let coordinates = routedGitHubCoordinates {
      return .github(repoOwner: coordinates.repoOwner, repoName: coordinates.repoName, githubPrNumber: coordinates.githubPrNumber)
    }
    if let githubItem, !githubItem.repoOwner.isEmpty, !githubItem.repoName.isEmpty, githubItem.githubPrNumber > 0 {
      if let linked = githubItem.linkedPrId { return .row(linked) }
      return .github(repoOwner: githubItem.repoOwner, repoName: githubItem.repoName, githubPrNumber: githubItem.githubPrNumber)
    }
    return nil
  }

  private func pollChecksWhileRunning() async {
    let clock = ContinuousClock()
    let startedAt = clock.now
    while !Task.isCancelled {
      let interval = clock.now - startedAt < Self.liveChecksSlowAfter
        ? Self.liveChecksInterval
        : Self.liveChecksSlowInterval
      try? await Task.sleep(for: interval)
      guard !Task.isCancelled else { return }
      await refreshChecksOnly()
    }
  }

  /// Swaps in fresh checks without the rest of the detail fan-out. When the
  /// last running check finishes, one full reload picks up what CI settling
  /// changes elsewhere (the merge box, the status line).
  private func refreshChecksOnly() async {
    guard let target = liveChecksTarget else { return }
    let requestedPrId = effectivePrId
    let fresh: [PrCheck]
    do {
      switch target {
      case .row(let id):
        fresh = try await syncService.fetchPullRequestChecks(prId: id)
      case .github(let owner, let name, let number):
        fresh = try await syncService.fetchPullRequestChecks(repoOwner: owner, repoName: name, githubPrNumber: number)
      }
    } catch {
      // A slow or dropped read: keep what is shown and try on the next tick.
      return
    }
    guard !Task.isCancelled, requestedPrId == effectivePrId, var current = data.snapshot else { return }
    guard current.checks != fresh else { return }
    let wasRunning = checksAreRunning
    // A check that is gone was an earlier commit's (or ran again): the rest of
    // the page is behind too.
    let replaced = !Set(current.checks.map(\.id)).isSubset(of: fresh.map(\.id))
    if replaced { data.checksAreNewerThanStatus = true }
    current.checks = fresh
    data.snapshot = current
    data.derive()
    if replaced || (wasRunning && !checksAreRunning) {
      // Settling clears the poll key, which cancels this task: the reload
      // runs on its own so it is not cancelled with it.
      Task { await reload(includeLiveSidecars: true) }
    }
  }

  @MainActor
  private func retryPrDetailLoad() async {
    data.hasAttemptedInitialLoad = false
    data.errorMessage = nil
    await reload(refreshRemote: true)
  }

  @MainActor
  private func fetchGitHubFallbackItem(requestedPrNumber: Int?) async -> GitHubPrListItem? {
    guard let github = try? await syncService.fetchGitHubPullRequestSnapshot(
      includeExternalClosed: true,
      historyPageLimit: 2
    ) else { return nil }
    let routeScope = requestedRepoScope
    return repoScopedGitHubPullRequests(from: github)
      .first {
        let identityMatches = $0.linkedPrId == prId || $0.id == prId
        let numberMatches = requestedPrNumber != nil && $0.githubPrNumber == requestedPrNumber
        guard identityMatches || numberMatches else { return false }
        guard let routeScope else { return true }
        return $0.repoOwner.caseInsensitiveCompare(routeScope.repoOwner) == .orderedSame
          && $0.repoName.caseInsensitiveCompare(routeScope.repoName) == .orderedSame
      }
  }

  /// Main detail-action funnel. Routes through the durable service registry
  /// keyed by `detailActionKey` so the spinner + completion survive a tab switch
  /// + remount: the remote round-trip runs at the service level and COMPLETES
  /// regardless of this view's lifecycle. The view-side success/error toast and
  /// reload only run when the view is still alive — acceptable for ephemeral
  /// feedback; the durable part is the in-flight state and the work itself.
  @MainActor
  private func runPrAction(
    _ label: String,
    success: String? = nil,
    action: @escaping () async throws -> Void,
    successText: (@MainActor () -> String?)? = nil,
    onSuccess: @escaping @MainActor () -> Void = {},
    onRead: @escaping @MainActor (_ readBack: Bool) -> Void = { _ in },
    onFailure: @escaping @MainActor (_ message: String) -> Void = { _ in }
  ) {
    guard let actionablePrId else { return }
    let service = syncService
    let key = detailActionKey
    service.runDurablePrAction(
      key: key,
      label: label,
      operation: {
        try await action()
        // Refresh remote snapshots at the service level so the result lands
        // even if the view is gone by the time the round-trip completes.
        try? await service.refreshPullRequestSnapshots(prId: actionablePrId)
      },
      onSuccess: {
        onSuccess()
        Task { onRead(await reload(includeLiveSidecars: true, afterChange: true)) }
        ADEHaptics.success()
        toast = ADEToastMessage(text: successText?() ?? success ?? "\(label) done")
      },
      onFailure: { error in
        onFailure(error.localizedDescription)
        Task { await reload(includeLiveSidecars: true) }
        ADEHaptics.error()
        toast = ADEToastMessage(text: error.localizedDescription, kind: .failure)
      }
    )
  }

  /// Draws an edit and closes its sheet at once, then saves it. The edit stays
  /// drawn until the read after the save has GitHub's copy. A save that fails
  /// takes it back and opens the sheet again with what was typed.
  private func saveEdit(
    _ sheet: PrDetailEditorSheet,
    text: String,
    label: String,
    success: String,
    show: (inout PrDetailEdits) -> Void,
    save: @escaping (_ prId: String) async throws -> Void
  ) {
    guard let actionablePrId else { return }
    let data = data
    place.editor = nil
    let saved = data.show(show)
    runPrAction(
      label,
      success: success,
      action: { try await save(actionablePrId) },
      onRead: { readBack in
        guard data.settle(saved, readBack: readBack), let snapshot = data.snapshot, let row = data.pr?.id else { return }
        Task { await syncService.savePullRequestSnapshotCache(prId: row, snapshot: snapshot) }
      },
      onFailure: { message in
        data.drop(saved)
        giveBack(sheet, text: text, error: message)
      }
    )
  }

  /// The place that is current when a save ends: the page can have been closed
  /// and opened again since.
  private func giveBack(_ sheet: PrDetailEditorSheet, text: String, event: PrReviewEventOption = .comment, error: String) {
    PrDetailPlace.opening(prId: prId, surface: place.surface, tab: place.tab, scope: syncService.screenScope)
      .giveBack(sheet, text: text, event: event, error: error)
  }

  /// The same for text typed on the page itself. It goes under anything typed
  /// since.
  private func giveBack(
    _ text: String,
    to draft: ReferenceWritableKeyPath<PrPagePlace, String>,
    separator: String = "\n\n"
  ) {
    let page = PrDetailPlace.opening(prId: prId, surface: place.surface, tab: place.tab, scope: syncService.screenScope).page
    let typed = page[keyPath: draft]
    guard !typed.contains(text) else { return }
    page[keyPath: draft] = typed.isEmpty ? text : typed + separator + text
  }

  private func setLabels(_ names: [String], sheet: PrDetailEditorSheet, text: String) {
    let known = snapshot?.detail?.labels ?? []
    let labels = names.map { name in
      known.first { $0.name.caseInsensitiveCompare(name) == .orderedSame } ?? PrLabel(name: name, color: "ededed", description: nil)
    }
    saveEdit(sheet, text: text, label: "Updating labels", success: "Labels updated", show: { $0.labels = labels }) {
      try await syncService.setPullRequestLabels(prId: $0, labels: names)
    }
  }

  private func mergeCurrentPr(
    bypassRules: Bool = false,
    commitTitle: String? = nil,
    commitBody: String? = nil
  ) {
    // Clamp to repository-allowed merge methods when known.
    let effectiveMethod = availableMergeMethods.contains(mergeMethod) ? mergeMethod : (availableMergeMethods.first ?? mergeMethod)
    // Stale-head guard: pass the SHA the status was computed against so GitHub
    // rejects (409) if the head advanced while the sheet was open.
    let expectedHeadSha = snapshot?.status?.headSha
    let isStack = nativeStackMembership != nil
    let label = bypassRules ? "Merging (admin bypass)" : isStack ? "Merging the stack" : "Merging pull request"
    let outcome = PrLandOutcomeBox()
    let githubUrl = currentPr.githubUrl
    runPrAction(label, success: nil, action: {
      do {
        let result = try await syncService.mergePullRequest(
          prId: effectivePrId,
          method: effectiveMethod.rawValue,
          bypassRules: bypassRules,
          commitTitle: commitTitle,
          commitBody: commitBody,
          expectedHeadSha: expectedHeadSha
        )
        await MainActor.run {
          outcome.result = result
        }
      } catch let error where isStack && error.localizedDescription.contains("merge the stack on GitHub") {
        // A computer on an older ADE cannot merge a stack; it says to use
        // GitHub. Open the PR there, as this screen did before.
        openGitHub(urlString: githubUrl)
        throw error
      }
    }, successText: { outcome.successText })
  }

  private func closeCurrentPr() {
    runPrAction("Closing pull request", success: "Pull request closed") { try await syncService.closePullRequest(prId: effectivePrId) }
  }

  private func reopenCurrentPr() {
    runPrAction("Reopening pull request", success: "Pull request reopened") { try await syncService.reopenPullRequest(prId: effectivePrId) }
  }

  /// Auto-map the current (unmapped) PR: create a lane from its head branch via
  /// the durable action wrapper so the spinner survives a tab switch. On a
  /// blocking conflict the message surfaces through the standard failure path.
  /// `machine` is where the lane is made; nil (or the workspace owner) keeps
  /// the command on the workspace owner.
  private func autoMapCurrentPr(on machine: PrLaneMachine?) {
    autoMapRequest = nil
    let owner = currentPr.repoOwner
    let repo = currentPr.repoName
    let number = currentPr.githubPrNumber
    guard !owner.isEmpty, !repo.isEmpty else { return }
    let onRemote = machine?.target != nil
    runPrAction(
      "Creating lane from PR branch",
      success: "Lane created",
      action: {
        let result: PrAutoMapCreateResult
        if let machine {
          result = try await syncService.createLaneFromPrBranch(
            repoOwner: owner, repoName: repo, githubPrNumber: number, on: machine
          )
        } else {
          result = try await syncService.createLaneFromPrBranch(
            repoOwner: owner, repoName: repo, githubPrNumber: number
          )
        }
        if let conflict = result.preflight.blockingConflict {
          throw PrAutoMapError.blocked(conflict.message)
        }
      },
      onSuccess: {
        guard onRemote, let onRemoteLinksChanged else { return }
        Task { await onRemoteLinksChanged() }
      }
    )
  }

  /// Opens the PR's lane in the Lanes tab. A namespaced id names the lane's
  /// machine.
  private func openCurrentLane() {
    let laneId = currentPr.laneId
    guard !laneId.isEmpty else { return }
    syncService.requestedLaneNavigation = LaneNavigationRequest(laneId: laneId)
  }

  private func requestReviewers(_ logins: String, onFailure: @escaping @MainActor (String) -> Void) {
    let reviewers = logins
      .split(separator: ",")
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }

    guard !reviewers.isEmpty else { return }

    runPrAction(
      "Requesting reviewers",
      success: "Review requested",
      action: { try await syncService.requestReviewers(prId: effectivePrId, reviewers: reviewers) },
      onFailure: onFailure
    )
  }

  private func rerunChecks() {
    runPrAction("Re-running checks", success: "Checks re-running") { try await syncService.rerunPullRequestChecks(prId: effectivePrId) }
  }

  private func submitComment(_ text: String, onFailure: @escaping @MainActor (String) -> Void) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    runPrAction(
      "Posting comment",
      success: "Comment posted",
      action: { try await syncService.addPullRequestComment(prId: effectivePrId, body: trimmed) },
      onFailure: onFailure
    )
  }

  private func submitReview(_ event: PrReviewEventOption, _ body: String?, onFailure: @escaping @MainActor (String) -> Void) {
    runPrAction(
      "Submitting review",
      success: "Review submitted",
      action: { try await syncService.submitPullRequestReview(prId: effectivePrId, event: event.rawValue, body: body) },
      onFailure: onFailure
    )
  }

  private func replyToThread(threadId: String, body: String) {
    let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    runPrAction("Replying to review thread", success: "Reply posted") {
      try await syncService.replyToPullRequestReviewThread(prId: effectivePrId, threadId: threadId, body: trimmed)
    }
  }

  private func setThreadResolved(threadId: String, resolved: Bool) {
    runPrAction(resolved ? "Resolving review thread" : "Reopening review thread", success: resolved ? "Thread resolved" : "Thread reopened") {
      try await syncService.setPullRequestReviewThreadResolved(prId: effectivePrId, threadId: threadId, resolved: resolved)
    }
  }

  private func askCleanup(_ choice: PrCleanupChoice) {
    cleanupChoice = choice
    cleanupPlace = Result { try syncService.place(ofLane: currentPr.laneId) }
    cleanupConfirmationPresented = true
  }

  private func performCleanup() async {
    // A lane of another machine is archived or deleted there, by its
    // namespaced id.
    let laneId = currentPr.laneId
    guard !laneId.isEmpty else { return }
    let choice = cleanupChoice
    let place = cleanupPlace
    let token = syncService.beginPrAction(
      key: detailActionKey,
      label: choice == .archive ? "Archiving lane" : "Deleting lane and branch"
    )
    defer { syncService.endPrAction(key: detailActionKey, token: token) }
    do {
      switch choice {
      case .archive:
        try await syncService.setLaneArchived(laneId, archived: true, at: place)
      case .deleteBranch:
        try await syncService.deleteLane(laneId, at: place.get(), deleteBranch: true, deleteRemoteBranch: true)
      }
      toast = ADEToastMessage(text: choice == .archive ? "Lane archived" : "Lane and branch deleted")
    } catch {
      toast = ADEToastMessage(text: error.localizedDescription, kind: .failure)
    }
    await reload(refreshRemote: true)
  }

  private func openGitHub(urlString: String) {
    guard let url = URL(string: urlString) else { return }
    UIApplication.shared.open(url)
  }

  @MainActor
  private func openFileInFiles(_ file: PrFile) async {
    let laneId = currentPr.laneId
    guard !laneId.isEmpty else {
      toast = ADEToastMessage(text: "This PR has no lane, so Files cannot open it.", kind: .info)
      return
    }

    do {
      // The database knows the lane's workspace, so Files opens at once and
      // reads the file itself. Only an unknown lane asks the computer first.
      var workspace = await syncService.cachedFilesWorkspaces().first { $0.laneId == laneId }
      if workspace == nil {
        workspace = try await syncService.listWorkspaces().first { $0.laneId == laneId }
      }
      guard let workspace else {
        toast = ADEToastMessage(text: "No Files workspace for this lane yet.", kind: .info)
        return
      }
      syncService.requestedFilesNavigation = FilesNavigationRequest(
        workspaceId: workspace.id,
        laneId: laneId,
        relativePath: file.filename
      )
    } catch {
      ADEHaptics.error()
      toast = ADEToastMessage(text: error.localizedDescription, kind: .failure)
    }
  }

  private func copyFilePath(_ file: PrFile) {
    UIPasteboard.general.string = file.filename
    toast = ADEToastMessage(text: "Path copied")
  }

  // MARK: - The detail

  /// `PrDuoDetail` over this screen's state and actions, in every context.
  /// Before the first load lands it draws its loading or unavailable state
  /// itself, so the chrome around it never changes under the reader.
  private func unifiedDetail(context: PrDetailContext) -> some View {
    PrDuoDetail(
      model: duoModel,
      actions: duoActions,
      tab: $place.tab,
      mergeMethod: $mergeMethod,
      context: context,
      place: place.page,
      header: {
        PrFlatDetailHeader(
          createdAt: githubItem?.createdAt ?? currentPr.createdAt,
          updatedAt: githubItem?.updatedAt ?? currentPr.updatedAt,
          title: currentPr.title,
          baseBranch: currentPr.baseBranch,
          headBranch: currentPr.headBranch,
          laneName: laneName,
          ghostLaneName: (githubItem?.detached ?? pr?.detached)?.laneName,
          machineName: machineContext.machineName(forLaneId: currentPr.laneId),
          stackLabel: stackLabel,
          onOpenLane: currentPr.laneId.isEmpty ? nil : openCurrentLane,
          onOpenStack: nativeStackMembership != nil ? { openGitHub(urlString: currentPr.githubUrl) } : nil,
          canCreateLane: canAutoMapCurrentPr && githubItem != nil,
          canLinkLane: canMapCurrentPr,
          onCreateLane: presentCreateLane,
          onLinkLane: { if let githubItem { laneLinkItem = githubItem } },
          showsTitle: context == .pane,
          state: context == .pane ? displayedState : nil,
          additions: currentPr.additions,
          deletions: currentPr.deletions,
          compact: context == .pane,
          machineIsOffline: offlineMachineName != nil
        )
      },
      overflow: { moreMenuItems }
    )
  }

  private var detailPhase: PrDuoPhase {
    if isAwaitingInitialPrDetail { return .loading }
    if isPrDetailUnavailable {
      guard showsLive else { return .unavailable("Reconnect to your computer to load \(unavailablePrLabel).") }
      let failure = "\(Brand.name) could not load \(unavailablePrLabel)."
      return .unavailable(errorMessage.map { "\(failure) \($0)" } ?? failure)
    }
    return .ready
  }

  private var duoModel: PrDuoDetailModel {
    let step = nextStep
    let state = displayedState
    var notices: [PrDuoNotice] = []
    if let errorMessage, !inputs.isHostUnreachable {
      notices.append(PrDuoNotice(id: "error", message: errorMessage, isError: true))
    }
    if showsLive, let githubRateLimitNotice {
      notices.append(PrDuoNotice(id: "github-rate-limited", message: githubRateLimitNotice, isError: false))
    }
    if !unavailableDetailParts.isEmpty {
      let parts = unavailableDetailParts.map { $0.replacingOccurrences(of: "_", with: " ") }.joined(separator: ", ")
      notices.append(PrDuoNotice(id: "partial", message: "Could not refresh \(parts). This is partial, not empty.", isError: false))
    }
    var mergedSummary: String?
    if state == "merged" {
      let by = currentPr.mergedBy.map { " by \($0.login)" } ?? ""
      let at = prCompactRelativeTime(currentPr.mergedAt)
      mergedSummary = "Merged into \(currentPr.baseBranch)\(by)\(at.isEmpty ? "" : " · \(at) ago")"
    }
    return PrDuoDetailModel(
      title: currentPr.title,
      number: displayedPrNumber ?? currentPr.githubPrNumber,
      repository: routedRepository,
      state: state,
      author: snapshot?.detail?.author.login ?? githubItem?.author,
      description: cleanedDescription,
      digest: digest,
      verifySummaries: data.verifySummaries,
      headSha: data.checksHeadSha,
      threadsById: threadsById,
      isLoadingDescription: isAwaitingPrDetail,
      descriptionState: descriptionState,
      isLoadingActivity: isLoadingActivity,
      notices: notices,
      files: snapshot?.files ?? [],
      filesLoading: filesLoading,
      filesUnavailableMessage: filesUnavailableMessage,
      // Files reads the workspace owner only, so a lane of another machine
      // cannot open there yet.
      canOpenFiles: !currentPr.laneId.isEmpty && !isWorkRemoteLaneId(currentPr.laneId),
      checks: snapshot?.checks ?? [],
      checksLoading: checksLoading,
      checksUnavailableMessage: checksUnavailableMessage,
      overallChecksStatus: snapshot?.status?.checksStatus ?? currentPr.checksStatus,
      checksReason: snapshot?.status?.checksReason ?? currentPr.checksReason,
      missingRequired: snapshot?.status?.checksMissingRequired ?? currentPr.checksMissingRequired ?? [],
      actionRuns: actionRuns,
      deployments: deployments,
      canRerun: canRerunChecks && canRunPrActions,
      step: step,
      mergeStatus: step.kind == .merged || step.kind == .closed ? .known : mergeStatusPresence,
      busyLabel: detailBusyLabel,
      canAct: canRunPrActions,
      canComment: canRunPrActions && canAddComment,
      canReview: canRunPrActions && (state == "open" || state == "draft"),
      canEditMetadata: canUpdateCurrentPrMetadata,
      detail: snapshot?.detail,
      reviews: snapshot?.reviews ?? [],
      stack: nativeStackMembership.map { PrDuoStackMerge(position: $0.position, size: $0.size, count: stackMergeCount) },
      isDraft: isCurrentPrDraft,
      mergedSummary: mergedSummary,
      canArchiveLane: !currentPr.laneId.isEmpty && canRunLaneActions && !laneRestsOnCloud(currentPr.laneId, sync: syncService),
      canMergeAnyway: canRunPrActions
        && (nativeStackMembership == nil || stackMergeCount == 1 || syncService.supportsStackLayeredBypass),
      canOpenGitHub: canOpenCurrentPrInGitHub,
      conversation: conversationControls,
      phase: detailPhase,
      mergeBlockedReason: nil,
      allowedMergeMethods: availableMergeMethods
    )
  }

  /// Reactions and edits need a live host that advertises them, a PR id to
  /// send, and the account they are made as (so "yours" is known).
  private var conversationControls: PrConversationControls {
    let login = syncService.githubWriteLogin
    let live = showsLive && hasActionablePrId
    return PrConversationControls(
      viewerLogin: login,
      canReact: live && login != nil && syncService.supportsPullRequestReactions,
      canEditComments: live && !isDetailBusy && syncService.supportsPullRequestCommentEdit,
      descriptionSubjectId: nonEmptyTrimmed(snapshot?.detail?.nodeId),
      descriptionReactions: snapshot?.detail?.reactions ?? []
    )
  }

  private var duoActions: PrDuoDetailActions {
    PrDuoDetailActions(
      refresh: { await reload(refreshRemote: true) },
      retry: { Task { await retryPrDetailLoad() } },
      reply: { threadId, body in replyToThread(threadId: threadId, body: body) },
      resolve: { threadId, resolved in setThreadResolved(threadId: threadId, resolved: resolved) },
      openFile: { file in Task { await openFileInFiles(file) } },
      copyPath: copyFilePath,
      rerun: rerunChecks,
      runStep: runNextStep,
      stepLabel: nextStepLabel,
      stepAvailable: nextStepAvailable,
      cleanupLabel: deletesCloudLane ? "Delete lane…" : "Delete lane and branch…",
      merge: { mergeCurrentPr() },
      mergeAnyway: { mergeAnywayConfirmationPresented = true },
      stackMerge: { stackMergeConfirmationPresented = true },
      archiveLane: {
        askCleanup(.archive)
      },
      comment: { body in
        submitComment(body) { _ in giveBack(body, to: \.commentDraft) }
      },
      review: { event, body in
        submitReview(event, body) { _ in
          if let body { giveBack(body, to: \.commentDraft) }
        }
      },
      requestReviewers: { logins in
        let text = logins.joined(separator: ", ")
        requestReviewers(text) { _ in giveBack(text, to: \.reviewerDraft, separator: ", ") }
      },
      setLabels: { labels in
        setLabels(labels, sheet: .labels(""), text: labels.joined(separator: ", "))
      },
      openGitHub: { openGitHub(urlString: currentPr.githubUrl) },
      react: { subjectId, content in
        try await syncService.reactToPullRequest(prId: effectivePrId, subjectId: subjectId, content: content)
      },
      reactionFailed: { error in
        ADEHaptics.error()
        toast = ADEToastMessage(text: "Couldn't add the reaction", kind: .failure, detail: error.localizedDescription)
      },
      editComment: { entry in
        guard let githubId = entry.commentGithubId else { return }
        place.edit(.editComment(githubId: githubId, source: entry.commentSource ?? "issue", body: entry.body ?? ""))
      }
    )
  }
}

private struct PrSingleLineEditSheet: View {
  @Environment(\.dismiss) private var dismiss
  let title: String
  let fieldTitle: String
  /// Why the last save of this text failed.
  let error: String?
  let submitTitle: String
  let onSubmit: (String) -> Void
  @State private var value: String

  init(
    title: String,
    fieldTitle: String,
    initialValue: String,
    error: String?,
    submitTitle: String,
    onSubmit: @escaping (String) -> Void
  ) {
    self.title = title
    self.fieldTitle = fieldTitle
    self.error = error
    self.submitTitle = submitTitle
    self.onSubmit = onSubmit
    _value = State(initialValue: initialValue)
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField(fieldTitle, text: $value, axis: .vertical)
            .lineLimit(1...4)
        } header: {
          Text(fieldTitle)
        } footer: {
          PrEditFailureText(message: error)
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitTitle) {
            onSubmit(value.trimmingCharacters(in: .whitespacesAndNewlines))
          }
          .disabled(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }
}


private struct PrMultilineEditSheet: View {
  @Environment(\.dismiss) private var dismiss
  let title: String
  let sectionTitle: String
  /// Why the last save of this text failed.
  let error: String?
  let submitTitle: String
  let onSubmit: (String) -> Void
  @State private var value: String

  init(title: String, sectionTitle: String, initialValue: String, error: String?, submitTitle: String, onSubmit: @escaping (String) -> Void) {
    self.title = title
    self.sectionTitle = sectionTitle
    self.error = error
    self.submitTitle = submitTitle
    self.onSubmit = onSubmit
    _value = State(initialValue: initialValue)
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextEditor(text: $value)
            .frame(minHeight: 180)
        } header: {
          Text(sectionTitle)
        } footer: {
          PrEditFailureText(message: error)
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitTitle) { onSubmit(value) }
            .disabled(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }
}

/// A failed save, said under the text it is about.
private struct PrEditFailureText: View {
  let message: String?

  var body: some View {
    if let message {
      Text(message).foregroundStyle(ADEColor.dangerText)
    }
  }
}

private struct PrSubmitReviewSheet: View {
  @Environment(\.dismiss) private var dismiss
  let error: String?
  let onSubmit: (PrReviewEventOption, String?) -> Void
  @State private var event: PrReviewEventOption
  @State private var reviewBody: String

  init(
    initialEvent: PrReviewEventOption,
    initialBody: String,
    error: String?,
    onSubmit: @escaping (PrReviewEventOption, String?) -> Void
  ) {
    self.error = error
    self.onSubmit = onSubmit
    _event = State(initialValue: initialEvent)
    _reviewBody = State(initialValue: initialBody)
  }

  private var submitDisabled: Bool {
    event != .approve && reviewBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Picker("Decision", selection: $event) {
            ForEach(PrReviewEventOption.allCases) { option in
              Text(option.title).tag(option)
            }
          }
          .pickerStyle(.segmented)
        }
        Section {
          TextEditor(text: $reviewBody)
            .frame(minHeight: 140)
        } header: {
          Text("Review")
        } footer: {
          if error != nil {
            PrEditFailureText(message: error)
          } else {
            Text("Approvals can go without a note; comments and requested changes need one.")
          }
        }
      }
      .navigationTitle("Submit review")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Submit") {
            let trimmed = reviewBody.trimmingCharacters(in: .whitespacesAndNewlines)
            onSubmit(event, trimmed.isEmpty ? nil : trimmed)
          }
          .disabled(submitDisabled)
        }
      }
    }
  }
}

/// Carries a merge result out of the durable action closure to its toast.
@MainActor
private final class PrLandOutcomeBox {
  var result: LandResult?

  var successText: String {
    guard let result else { return "Merged" }
    if result.isInFlight { return result.error ?? "GitHub is merging the stack." }
    if let numbers = result.stackPrNumbers, numbers.count > 1 {
      return "Merged \(numbers.count) stacked PRs"
    }
    return "Merged"
  }
}

// MARK: - Duo column

/// What the Duo's PR column shows. Built by `PrDetailView` from its loaded
/// state, and by the fixtures from fixture data.
struct PrDuoDetailModel {
  var title: String
  var number: Int
  var repository: String? = nil
  var state: String
  var author: String?
  var description: String
  var digest: PrConversationDigest
  var verifySummaries: [PrVerifyPayload] = []
  var headSha: String? = nil
  var threadsById: [String: PrReviewThread]
  var isLoadingDescription = false
  var descriptionState: PrDescriptionState? = nil
  var isLoadingActivity = false
  var notices: [PrDuoNotice] = []
  var files: [PrFile]
  var filesLoading = false
  var filesUnavailableMessage: String? = nil
  var canOpenFiles: Bool
  var checks: [PrCheck]
  var checksLoading = false
  var checksUnavailableMessage: String? = nil
  var overallChecksStatus: String?
  var checksReason: String?
  var missingRequired: [String] = []
  var actionRuns: [PrActionRun]
  var deployments: [PrDeployment] = []
  var canRerun: Bool
  var step: PrNextStep
  var mergeStatus: PrMergeStatusPresence = .known
  var busyLabel: String?
  var canAct: Bool
  var canComment: Bool
  var canReview: Bool
  var canEditMetadata: Bool
  var detail: PrDetail?
  var reviews: [PrReview]
  var stack: PrDuoStackMerge?
  var isDraft = false
  var mergedSummary: String?
  var canArchiveLane: Bool
  var canMergeAnyway: Bool
  var canOpenGitHub: Bool
  /// Reactions and comment edits on the Overview.
  var conversation: PrConversationControls = .none
  /// Loading and unavailable draw inside the same view, so its chrome (the
  /// edge bar above all) is the same from the first frame.
  var phase: PrDuoPhase = .ready
  /// Why no merge can start, whatever GitHub says of the PR.
  var mergeBlockedReason: String? = nil
  /// Repository-allowed merge methods so the merge card never offers a disallowed option.
  var allowedMergeMethods: [PrMergeMethodOption] = PrMergeMethodOption.allCases

  /// "#1367 · arul28": beside the state pill under the title.
  var metaLine: String {
    let location = repository.map { "\($0) #\(number)" } ?? "#\(number)"
    return ([location] + [author].compactMap { $0 }.filter { !$0.isEmpty })
      .joined(separator: " · ")
  }

  /// "#1367 · Merged · arul28"
  var subtitle: String {
    let stateTitle: String
    switch state {
    case "merged": stateTitle = "Merged"
    case "closed": stateTitle = "Closed"
    case "draft": stateTitle = "Draft"
    default: stateTitle = "Open"
    }
    return (["#\(number)", stateTitle] + [author].compactMap { $0 }.filter { !$0.isEmpty })
      .joined(separator: " · ")
  }
}

struct PrDuoNotice: Identifiable, Equatable {
  let id: String
  let message: String
  let isError: Bool
}

/// What the Duo's PR column does, as the screen's own actions.
struct PrDuoDetailActions {
  var refresh: () async -> Void
  var retry: () -> Void
  var reply: (_ threadId: String, _ body: String) -> Void
  var resolve: (_ threadId: String, _ resolved: Bool) -> Void
  var openFile: (PrFile) -> Void
  var copyPath: (PrFile) -> Void
  var rerun: () -> Void
  var runStep: (PrNextStepAction) -> Void
  var stepLabel: (PrNextStepAction) -> String
  var stepAvailable: (PrNextStepAction) -> Bool
  /// The merged PR's lane cleanup button.
  var cleanupLabel = "Delete lane and branch…"
  var merge: () -> Void
  var mergeAnyway: () -> Void
  var stackMerge: () -> Void
  var archiveLane: () -> Void
  var comment: (String) -> Void
  var review: (PrReviewEventOption, String?) -> Void
  var requestReviewers: ([String]) -> Void
  var setLabels: ([String]) -> Void
  var openGitHub: () -> Void
  var react: (_ subjectId: String, _ content: String) async throws -> Void = { _, _ in }
  var reactionFailed: (Error) -> Void = { _ in }
  var editComment: (PrDigestEntry) -> Void = { _ in }
}

/// Where a PR's detail is shown. One view draws all three; only the chrome
/// around it changes.
enum PrDetailContext: Equatable {
  /// Pushed on a phone (and the Duo's closed display): the navigation bar
  /// carries back and ⋯.
  case phone
  /// The PRs tab's detail column on a wide screen (the Duo's inner display,
  /// an iPad). Held landscape on the Duo its toolbar is the edge bar, whose
  /// top carries the push ticks; ⋯ sits beside the title.
  case column
  /// Inside a Work chat's tools pane: no toolbar of its own (the chat's stack
  /// owns the bar) and no ticks; the title and ⋯ are the pane header's.
  case pane
}

/// Whether the detail has a PR to draw yet.
enum PrDuoPhase: Equatable {
  case loading
  case unavailable(String)
  case ready
}

/// A tap on a push tick: scroll the thread to that push.
private struct PrTickScrollRequest: Equatable {
  let itemId: String
  let nonce: Int
}

/// One PR, as desktop lays it out (`PrDetailPane`) and Apple draws it: the
/// title block, the branch and lane line and Overview / Files / Checks stay
/// at the top; the thread scrolls under them. Desktop's floating dock (Merge,
/// Comment, Reviewers, Labels, Assignees) floats over the Overview's bottom
/// trailing corner, a column of glass bubbles where there is height, a row
/// along the bottom on a phone. Each opens desktop's card as a popover.
///
/// The push ticks (desktop's timeline rail) sit on the thread's trailing
/// edge, except held landscape on the Duo's PRs tab, where they are the top
/// of the edge bar.
///
/// Files and Checks use the width in a column: list beside the diff or the
/// check, one per page when book-folded, top and bottom halves held portrait.
/// On a phone and in a pane they are lists that push.
struct PrDuoDetail<Header: View, Overflow: View>: View {
  let model: PrDuoDetailModel
  let actions: PrDuoDetailActions
  @Binding var tab: PrDetailTab
  @Binding var mergeMethod: PrMergeMethodOption
  let context: PrDetailContext
  @ViewBuilder let header: () -> Header
  @ViewBuilder let overflow: () -> Overflow

  @Environment(\.duoSplit) private var split
  @Environment(\.duoLayout) private var duo
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.dismiss) private var dismiss
  @State private var dock: PrDuoDock?
  @State private var activePush: String?
  @State private var scrollRequest: PrTickScrollRequest?
  @State private var overviewSize: CGSize = .zero
  @StateObject private var place: PrPagePlace

  init(
    model: PrDuoDetailModel,
    actions: PrDuoDetailActions,
    tab: Binding<PrDetailTab>,
    mergeMethod: Binding<PrMergeMethodOption>,
    context: PrDetailContext = .column,
    place: PrPagePlace? = nil,
    initialDock: PrDuoDock? = nil,
    @ViewBuilder header: @escaping () -> Header,
    @ViewBuilder overflow: @escaping () -> Overflow
  ) {
    self.model = model
    self.actions = actions
    _tab = tab
    _mergeMethod = mergeMethod
    self.context = context
    self.header = header
    self.overflow = overflow
    self.initialDock = initialDock
    _place = StateObject(wrappedValue: place ?? PrPagePlace())
  }

  /// A card to open once the column is on screen (fixtures). A popover asked
  /// for before its anchor is laid out never shows.
  private let initialDock: PrDuoDock?

  /// Outside a split (a sheet) the column is narrow: lay it out as portrait.
  private var family: DuoFamily { split?.family ?? .tall }

  private var isReady: Bool { model.phase == .ready }

  private var ticks: [PrDigestPushTick] { prDigestPushTicks(model.digest) }

  /// Held landscape on the Duo, the PRs tab's ticks are the top of the edge
  /// bar: the rail top belongs to what is on the right.
  private var ticksInRail: Bool { context == .column && duo.hasEdgeBar }

  /// Elsewhere they ride the thread's trailing edge, as on desktop; a pane
  /// has the chat's controls around it and leaves them out.
  private var ticksInContent: Bool { context != .pane && !ticksInRail && ticks.count > 1 }

  /// A column of bubbles where there is height and width for it (a column, a
  /// tall pane); a row along the bottom on a phone or a short pane.
  private var dockIsVertical: Bool {
    switch context {
    // Beside the Duo's edge bar the bubbles stand in a column off the rail;
    // everywhere else (an iPad, the Duo upright) the same row along the
    // bottom the phone has, so the PR reads the same on every device.
    case .column: return duo.hasEdgeBar
    case .phone: return false
    case .pane: return overviewSize.height >= 440 && overviewSize.width >= 420
    }
  }

  /// The Duo's outer display, upright: the bar's trailing items are its edge
  /// rail, so the dock's bubbles stand there under ⋯ (as a chat's buttons do)
  /// instead of floating over the thread.
  private var dockInRail: Bool { context != .pane && duo.hasEdgeRail && !duo.hasEdgeBar }

  /// The dock as a row along the bottom: a phone, the Duo upright on an iPad.
  private var showsRowDock: Bool { isReady && !dockIsVertical && !dockInRail }

  var body: some View {
    switch context {
    case .pane:
      page
    case .phone, .column:
      page
        .toolbar { toolbarItems }
        .toolbar(controlsInTitleRow ? .hidden : .automatic, for: .navigationBar)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
    }
  }

  /// A phone held landscape has little height: back and ⋯ join the title's
  /// row instead of taking a bar of their own above it. (The Duo's closed
  /// display keeps them at the edge bar's top.)
  private var controlsInTitleRow: Bool {
    // The PRs tab on a phone is the split folded to one column: a column
    // context, with the same little height.
    (context == .phone || (context == .column && !duo.isWide))
      && verticalSizeClass == .compact && !duo.hasEdgeBar
  }

  private var page: some View {
    content
      .safeAreaBar(edge: .top, spacing: 0) { headerBar }
      // A soft edge under the header: a hard one drew a band across the page.
      .scrollEdgeEffectStyle(.soft, for: .top)
      .overlay(alignment: .topTrailing) {
        if ticksInRail, !ticks.isEmpty {
          railTicks
        }
      }
      .background(ADEColor.pageBackground)
      // Files wants both pages for the list and the diff: the PR list folds
      // behind the sidebar toggle while it is open.
      .onChange(of: tab == .files && context == .column, initial: true) { _, files in
        split?.setDetailWantsFullWidth(files)
      }
      .onDisappear { split?.setDetailWantsFullWidth(false) }
      .sheet(item: Binding(
        get: { dockInRail ? dock : nil },
        set: { next in if next == nil, dockInRail { dock = nil } }
      )) { item in
        ScrollView { card(item) }
          .presentationDetents([.medium, .large])
          .presentationDragIndicator(.visible)
      }
      .task {
        guard let initialDock else { return }
        try? await Task.sleep(for: .milliseconds(700))
        dock = initialDock
      }
  }

  // MARK: Header

  /// The title block, the branch and lane line, and the tabs: pinned, with
  /// the thread scrolling under them behind the system's scroll edge.
  private var headerBar: some View {
    VStack(alignment: .leading, spacing: 10) {
      if context != .pane {
        titleBlock
      }
      if isReady {
        header()
      }
      tabPicker
    }
    .padding(.horizontal, 16)
    // Held landscape there is no top bar over the column: the title's first
    // line sits on the list column's title row.
    .padding(.top, context == .pane ? 2 : (context == .column && duo.hasEdgeBar ? 34 : (controlsInTitleRow ? 2 : 6)))
    .padding(.bottom, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var titleBlock: some View {
    HStack(alignment: .top, spacing: 12) {
      if controlsInTitleRow {
        Button {
          if context == .column, let split {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { split.toggleList() }
          } else {
            dismiss()
          }
        } label: {
          Image(systemName: "chevron.left")
            .font(.system(size: 16, weight: .semibold))
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("Back")
      }
      // Held landscape the edge bar drops a leading item, so the way back to
      // a folded list (Files takes both pages) sits beside the title.
      if ticksInRail, let split, split.listCollapsible {
        Button {
          withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { split.toggleList() }
        } label: {
          Image(systemName: "sidebar.left")
            .font(.system(size: 16, weight: .medium))
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel(split.listShown ? "Hide list" : "Show list")
      }
      VStack(alignment: .leading, spacing: 6) {
        if model.title.isEmpty {
          ADESkeletonView(width: 240, height: 18, cornerRadius: 4)
        } else {
          Text(model.title)
            .font(.title3.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(controlsInTitleRow ? 1 : 3)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .accessibilityAddTraits(.isHeader)
        }
        HStack(spacing: 8) {
          // A page opened by its address knows no state until the PR loads.
          if isReady { PrStatePill(state: model.state) }
          Text(model.metaLine)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(model.repository == nil ? 1 : nil)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      // Held landscape the column's bar is the edge bar, whose top is the
      // ticks, so ⋯ sits beside the title; with a normal bar (an iPad, the
      // Duo upright) it is the bar's trailing item, as on the phone.
      if (context == .column && duo.hasEdgeBar) || controlsInTitleRow {
        ADEMenu {
          overflow()
        } label: {
          Image(systemName: "ellipsis")
            .font(.system(size: 16, weight: .medium))
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("Pull request actions")
      }
    }
  }

  /// Desktop-grade compact pill tab strip: Overview, Files + count, and Checks
  /// with color-coded live CI status (red failing count, amber running progress,
  /// or green passing count).
  private var tabPicker: some View {
    let activeTab: PrDetailTab = tab == .activity ? .overview : tab
    return HStack(spacing: 4) {
      prTabButton(.overview, isSelected: activeTab == .overview) {
        Text(PrDetailTab.overview.title)
      }
      prTabButton(.files, isSelected: activeTab == .files) {
        HStack(spacing: 4) {
          Text(PrDetailTab.files.title)
          if !model.files.isEmpty {
            Text(verbatim: "\(model.files.count)")
              .font(.adeMono(10.5, weight: .semibold))
              .foregroundStyle(activeTab == .files ? ADEColor.textPrimary.opacity(0.75) : ADEColor.textMuted)
          }
        }
      }
      prTabButton(.checks, isSelected: activeTab == .checks) {
        HStack(spacing: 4) {
          Text(PrDetailTab.checks.title)
          checksTabBadge
        }
      }
    }
    .padding(3)
    .background(ADEColor.textPrimary.opacity(0.055), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(ADEFlat.hairline.opacity(0.65), lineWidth: 0.6)
    )
    .frame(maxWidth: .infinity)
  }

  private func prTabButton<Label: View>(
    _ target: PrDetailTab,
    isSelected: Bool,
    @ViewBuilder label: () -> Label
  ) -> some View {
    Button {
      guard target != tab else { return }
      ADEHaptics.light()
      dock = nil
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.18)) {
        tab = target
      }
    } label: {
      label()
        .font(.footnote.weight(isSelected ? .semibold : .medium))
        .foregroundStyle(isSelected ? ADEColor.textPrimary : ADEColor.textSecondary)
        .lineLimit(1)
        .frame(maxWidth: .infinity)
        .frame(height: 30)
        .background(
          isSelected
            ? AnyShapeStyle(ADEColor.cardBackground)
            : AnyShapeStyle(Color.clear),
          in: RoundedRectangle(cornerRadius: 7.5, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 7.5, style: .continuous)
            .stroke(isSelected ? ADEColor.textPrimary.opacity(0.08) : .clear, lineWidth: 0.6)
        )
        .shadow(color: isSelected ? .black.opacity(0.14) : .clear, radius: 3, y: 1)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
  }

  @ViewBuilder
  private var checksTabBadge: some View {
    let overall = model.overallChecksStatus?.lowercased()
    let hasMissingRequired = !model.missingRequired.isEmpty
    if !model.checks.isEmpty || hasMissingRequired {
      let stats = prChecksSummaryStats(
        checks: model.checks,
        overallChecksStatus: model.overallChecksStatus
      )
      if stats.fail > 0 {
        HStack(spacing: 2) {
          Circle()
            .fill(ADEColor.danger)
            .frame(width: 6, height: 6)
          Text(verbatim: "\(stats.fail)")
            .font(.adeMono(10.5, weight: .bold))
            .foregroundStyle(ADEColor.dangerText)
        }
      } else if stats.pending > 0 {
        HStack(spacing: 2) {
          Circle()
            .fill(ADEColor.warning)
            .frame(width: 6, height: 6)
          Text(verbatim: "\(stats.pass)/\(stats.total)")
            .font(.adeMono(10, weight: .semibold))
            .foregroundStyle(ADEColor.warningText)
        }
      } else if hasMissingRequired || overall == "pending" {
        HStack(spacing: 2) {
          Circle()
            .fill(ADEColor.warning)
            .frame(width: 6, height: 6)
          if hasMissingRequired {
            Text(verbatim: "\(model.missingRequired.count)")
              .font(.adeMono(10, weight: .semibold))
              .foregroundStyle(ADEColor.warningText)
          }
        }
      } else if stats.pass > 0 && overall != "not_run" {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(ADEColor.success)
      }
    }
  }

  @ViewBuilder
  private var content: some View {
    switch tab {
    case .overview, .activity:
      overview
    case .files:
      files
    case .checks:
      checks
    }
  }

  // MARK: Overview

  private var overview: some View {
    ListPlaceKeeper(place: place.overview.list, rows: overviewRows) { proxy, onScreen in
      List {
        Section {
          switch model.phase {
          case .loading:
            PrFlatDetailHeaderSkeleton()
              .adeFlatRow(separator: .hidden)
          case .unavailable(let message):
            ADEFlatInlineNotice(message: message, retry: actions.retry)
              .adeFlatRow(separator: .hidden)
            if model.canOpenGitHub {
              Button(action: actions.openGitHub) {
                Label("Open on GitHub", systemImage: "arrow.up.right.square")
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .adeFlatRow(separator: .hidden)
            }
          case .ready:
            ForEach(model.notices) { notice in
              Group {
                if notice.isError {
                  ADEFlatInlineNotice(message: notice.message, tint: ADEColor.danger, retry: actions.retry)
                } else {
                  ADEFlatInlineNotice(message: notice.message, retry: actions.retry)
                }
              }
              .adeFlatRow(separator: .hidden)
            }
          }
        }
        if isReady {
          PrOverviewSections(
            description: model.description,
            digest: model.digest,
            threadsById: model.threadsById,
            canAct: model.canAct,
            onReply: actions.reply,
            onResolve: actions.resolve,
            isLoading: model.isLoadingDescription,
            descriptionState: model.descriptionState,
            isLoadingActivity: model.isLoadingActivity,
            onRetry: model.notices.contains(where: \.isError) ? nil : actions.retry,
            conversation: model.conversation,
            onReact: actions.react,
            onReactionError: actions.reactionFailed,
            onEditComment: actions.editComment,
            place: place.overview,
            onScreen: onScreen
          )
        }
      }
      .adeFlatList()
      .listSectionSpacing(.compact)
      .adeScrollDiagnosticsSurface(.prDetail, key: "pr-detail-\(context)")
      .refreshable { await actions.refresh() }
      // Only the overview scrolls in a reading column. The dock and rail
      // stay at the edges of the pane and Files keeps the full diff width.
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
      // The ticks and a column of bubbles keep a strip of their own on the
      // trailing edge, so neither ever covers a row.
      .safeAreaInset(edge: .trailing, spacing: 0) { trailingStrip }
      .modifier(PrRowDockOverlay(
        enabled: showsRowDock,
        compactEdgeRail: duo.hasEdgeRail,
        hasEdgeBar: duo.hasEdgeBar
      ) { rowDock })
      .onGeometryChange(for: CGSize.self, of: { $0.size }) { size in
        overviewSize = size
      }
      .onChange(of: scrollRequest) { _, request in
        guard let request else { return }
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.3)) {
          proxy.scrollTo(request.itemId, anchor: .top)
        }
      }
    }
  }

  /// The Overview's rows, top to bottom, by the ids they have in the list.
  private func overviewRows() -> [String] {
    [PrOverviewSections.descriptionRowId] + model.digest.openThreads.map(\.id) + model.digest.items.map(\.id)
  }

  @ViewBuilder
  private var trailingStrip: some View {
    let showsDock = isReady && dockIsVertical
    if ticksInContent || showsDock {
      VStack(spacing: 0) {
        if ticksInContent {
          PrPushTickRail(ticks: ticks, activeId: activePush, onSelect: selectTick)
            .padding(.top, 8)
        }
        Spacer(minLength: 12)
        if showsDock {
          columnDock
            // The last bubble's bottom on the rail's bottom line.
            .duoEdgeBarAlignedBottom()
        }
      }
      .frame(width: showsDock ? 44 : 26)
      // Clear of the rows' trailing chevrons and times, so the bubbles do
      // not read as part of a row.
      .padding(.leading, showsDock ? 16 : 4)
      .padding(.trailing, showsDock ? 14 : 6)
    }
  }

  /// Held landscape on the Duo the ticks take the rail's top. The system bar
  /// only draws buttons (a custom view item is lifted out of the rail as a
  /// loose bubble), so the ticks are drawn into the rail's own strip, where
  /// its top group would sit: the same width, the same 24pt inset from the
  /// display's edge, from under the status items down to above the tabs.
  /// From the window's top to the top of the rail's top group (measured on
  /// the inner display, under the clock and the connection status).
  private static var railTopInset: CGFloat { 124 }

  private var railTicks: some View {
    PrPushTickRail(ticks: ticks, activeId: activePush, inBar: true, onSelect: selectTick)
      .padding(.horizontal, 5)
      .glassEffect(.regular, in: Capsule(style: .continuous))
      .padding(.top, Self.railTopInset)
      .padding(.trailing, DuoEdgeBar.bottomInset)
      .ignoresSafeArea(.container, edges: [.top, .trailing])
  }

  private func selectTick(_ tick: PrDigestPushTick) {
    activePush = tick.id
    let nonce = (scrollRequest?.nonce ?? 0) + 1
    if tab == .overview || tab == .activity {
      scrollRequest = PrTickScrollRequest(itemId: tick.itemId, nonce: nonce)
    } else {
      // The thread has to be on screen before it can scroll.
      dock = nil
      tab = .overview
      Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(250))
        scrollRequest = PrTickScrollRequest(itemId: tick.itemId, nonce: nonce)
      }
    }
  }

  // MARK: The dock

  private static var bubbleItems: [PrDuoDock] { PrDuoDock.allCases.filter { $0 != .merge } }

  /// Desktop's dock: Merge first (its ring the merge state), then Comment,
  /// Reviewers, Labels, Assignees, stacked up from the bottom trailing corner.
  private var columnDock: some View {
    GlassEffectContainer(spacing: 10) {
      VStack(spacing: 10) {
        bubble(.merge)
        ForEach(Self.bubbleItems) { item in
          bubble(item)
        }
      }
    }
  }

  /// The dock as a row along the bottom: the merge state spelled out, then
  /// the other bubbles.
  private var rowDock: some View {
    GlassEffectContainer(spacing: 8) {
      HStack(spacing: 6) {
        mergeCapsule
        ForEach(Self.bubbleItems) { item in
          bubble(item, size: 40)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
    // The thread fades out under the row, so no line reads through the glass:
    // solid by the capsules' top, a soft edge above them.
    .background(alignment: .bottom) {
      LinearGradient(
        stops: [
          .init(color: ADEColor.pageBackground.opacity(0), location: 0),
          .init(color: ADEColor.pageBackground.opacity(0.9), location: 0.22),
          .init(color: ADEColor.pageBackground, location: 0.36),
        ],
        startPoint: .top,
        endPoint: .bottom
      )
      // From above the capsules' top to the screen's bottom edge: solid by
      // the time the capsules start, so no row reads through their glass.
      .frame(height: 96)
      .ignoresSafeArea(edges: .bottom)
      .allowsHitTesting(false)
    }
  }

  private var mergeHeadline: String {
    if let busy = model.busyLabel { return busy }
    switch model.mergeStatus {
    case .known: return model.step.headline
    case .checking: return "Checking merge status…"
    case .unavailable: return "Merge status unavailable"
    }
  }

  private var mergeCapsule: some View {
    let ring = prDuoMergeRingColor(model.step, mergeStatus: model.mergeStatus)
    return Button {
      toggle(.merge)
    } label: {
      HStack(spacing: 8) {
        if model.busyLabel != nil || model.mergeStatus == .checking {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: "arrow.triangle.merge")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ring)
        }
        Text(mergeHeadline)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
        Spacer(minLength: 0)
      }
      .padding(.leading, 12)
      .padding(.trailing, 10)
      .frame(maxWidth: .infinity, minHeight: 40)
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .glassEffect(.regular.tint(ring.opacity(0.12)).interactive(), in: Capsule())
    .modifier(cardPopover(.merge))
    .accessibilityLabel("Merge: \(mergeHeadline)")
  }

  private func bubble(_ item: PrDuoDock, size: CGFloat = 44) -> some View {
    let isOpen = dock == item
    return Button {
      toggle(item)
    } label: {
      Group {
        if item == .merge {
          PrDuoMergeBubbleLabel(ring: prDuoMergeRingColor(model.step, mergeStatus: model.mergeStatus))
        } else {
          Image(systemName: item.symbol)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(isOpen ? ADEColor.accent : ADEColor.textPrimary)
        }
      }
      .frame(width: size, height: size)
      .contentShape(Circle())
      // The count is part of the label, so it draws above the bubble's
      // glass; as a sibling overlay the merged glass covered half of it.
      .overlay(alignment: .topTrailing) {
        let count = badgeCount(item)
        if count > 0 {
          Text(verbatim: "\(count)")
            .font(.system(size: 10, weight: .bold).monospacedDigit())
            .foregroundStyle(.white)
            .padding(.horizontal, 4)
            .frame(minWidth: 16, minHeight: 16)
            .background(ADEColor.accent, in: Capsule())
            .offset(x: 3, y: -3)
            .allowsHitTesting(false)
        }
      }
    }
    .buttonStyle(.plain)
    .glassEffect(.regular.interactive(), in: Circle())
    .modifier(cardPopover(item))
    .accessibilityLabel(item == .merge ? "Merge: \(mergeHeadline)" : item.title)
    .accessibilityValue(badgeCount(item) > 0 ? "\(badgeCount(item))" : "")
  }

  /// Each bubble opens its own card, its arrow on that bubble: beside a
  /// column of bubbles, above a row of them.
  private func cardPopover(_ item: PrDuoDock) -> PrDockCardPopover<some View> {
    PrDockCardPopover(
      isPresented: Binding(
        // On the rail the card is a sheet instead (see `railDockItems`).
        get: { dock == item && !dockInRail },
        set: { shown in if !shown, dock == item { dock = nil } }
      ),
      arrowEdge: dockIsVertical || dockInRail ? .trailing : .bottom
    ) {
      card(item)
    }
  }

  private func badgeCount(_ item: PrDuoDock) -> Int {
    switch item {
    case .reviewers: return reviewers.count
    case .labels: return model.detail?.labels.count ?? 0
    case .assignees: return model.detail?.assignees.count ?? 0
    case .merge, .comment: return 0
    }
  }

  // MARK: Toolbar

  @ToolbarContentBuilder
  private var toolbarItems: some ToolbarContent {
    switch context {
    case .phone:
      ToolbarItem(placement: .topBarTrailing) {
        ADEMenu {
          overflow()
        } label: {
          Image(systemName: "ellipsis")
            .accessibilityLabel("Pull request actions")
        }
      }
      railDockItems
    case .column, .pane:
      if !duo.hasEdgeBar {
        DuoSplitListToggle(split: split)
      }
      if context == .column && !duo.hasEdgeBar {
        ToolbarItem(placement: .topBarTrailing) {
          ADEMenu {
            overflow()
          } label: {
            Image(systemName: "ellipsis")
              .accessibilityLabel("Pull request actions")
          }
        }
        railDockItems
      }
    }
  }

  /// The dock on the outer display's rail: Merge (its symbol in the merge
  /// state's colour), then Comment, Reviewers, Labels, Assignees. A rail
  /// button cannot anchor a popover, so each card opens as a sheet.
  @ToolbarContentBuilder
  private var railDockItems: some ToolbarContent {
    if dockInRail && isReady {
      ToolbarSpacer(.fixed, placement: .topBarTrailing)
      ToolbarItemGroup(placement: .topBarTrailing) {
        railBubble(.merge)
        ForEach(Self.bubbleItems) { item in
          railBubble(item)
        }
      }
    }
  }

  private func railBubble(_ item: PrDuoDock) -> some View {
    let isOpen = dock == item
    let tint: Color? = item == .merge
      ? prDuoMergeRingColor(model.step, mergeStatus: model.mergeStatus)
      : (isOpen ? ADEColor.accent : nil)
    return Button {
      toggle(item)
    } label: {
      Label(item == .merge ? "Merge: \(mergeHeadline)" : item.title, systemImage: item.symbol)
    }
    .tint(tint)
    .badge(badgeCount(item))
  }

  // MARK: Files

  @ViewBuilder
  private var files: some View {
    // The phone lays the tab out as the wide column does held portrait: the
    // list over the diff. Only a chat's pane keeps a list that pushes.
    // Loading or empty, the list says so on its own.
    if context != .pane, !model.files.isEmpty {
      DuoLocalFoldReader { fold, size, landscape in
        // A phone held landscape has the width and not the height: side by
        // side, like the wide column.
        let sideBySide = family == .wide || (context == .phone && landscape)
        // One stack that turns, so the list and the diff stay the same views
        // and keep their places when the device is turned.
        let stack = sideBySide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        stack {
          filesList(selecting: true)
            .frame(
              width: sideBySide ? filesListWidth(fold, size) : nil,
              height: sideBySide ? nil : filesListTop(fold, size)
            )
          DuoPaneSeam(
            sideBySide: sideBySide,
            foldRect: sideBySide ? sideBySideRect(fold) : stackedRect(fold),
            reachesEdges: false
          )
          diffPane
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      // The file list and the diff scroll to the screen's bottom edge, like
      // the Overview; stopping at the home-indicator inset left a hard cut.
      .ignoresSafeArea(.container, edges: .bottom)
      .onAppear { selectFirstFileIfNeeded() }
      .onChange(of: model.files.map(\.filename)) { _, _ in selectFirstFileIfNeeded() }
    } else {
      filesList(selecting: false)
    }
  }

  private func filesListWidth(_ fold: DuoFold, _ size: CGSize) -> CGFloat {
    if case .sideBySide(let rect) = fold, rect.minX > 220 { return rect.minX }
    return min(300, size.width * 0.4)
  }

  private func filesListTop(_ fold: DuoFold, _ size: CGSize) -> CGFloat {
    if case .stacked(let rect) = fold, rect.minY > 160 { return rect.minY }
    // A short list takes only its own height; a long one stops at 40% and
    // scrolls, so the diff keeps the rest.
    return min(size.height * 0.4, filesListHeight)
  }

  private func filesList(selecting: Bool) -> some View {
    ListPlaceKeeper(place: place.files, rows: { prFileFolderGroups(model.files).flatMap { $0.files.map(\.file.filename) } }) { _, onScreen in
      List {
        PrFilesSections(
          files: model.files,
          isLoading: model.filesLoading,
          canOpenFiles: model.canOpenFiles,
          onOpenFile: actions.openFile,
          onCopyPath: actions.copyPath,
          unavailableMessage: model.filesUnavailableMessage,
          onRetry: actions.retry,
          selection: selecting ? $place.selectedFile : nil,
          diffs: place.diffs,
          onScreen: onScreen
        )
      }
      .adeFlatList()
      // Folder groups sit close together: the compact default left a gap
      // taller than a row above each folder header.
      .listSectionSpacing(4)
      .contentMargins(.bottom, 24, for: .scrollContent)
      .refreshable { await actions.refresh() }
    }
  }

  /// The file list's own height: the summary row, a header per folder and a
  /// row per file, plus its bottom margin.
  private var filesListHeight: CGFloat {
    let folders = prFileFolderGroups(model.files).count
    return 44 + CGFloat(folders) * 30 + CGFloat(model.files.count) * 46 + 24
  }

  private var currentFile: PrFile? {
    model.files.first { $0.filename == place.selectedFile } ?? model.files.first
  }

  @ViewBuilder
  private var diffPane: some View {
    if let file = currentFile {
      PrFileDiffScroll(file: file, places: place.diffs, bottomPadding: 24)
        .id(file.filename)
      // Long diff lines scroll inside their own rows; clip them to the column
      // so none of them runs under the edge bar.
      .clipped()
      .background(ADEColor.pageBackground)
    } else {
      ContentUnavailableView("No file selected", systemImage: "doc.text")
    }
  }

  private func selectFirstFileIfNeeded() {
    if place.selectedFile == nil || !model.files.contains(where: { $0.filename == place.selectedFile }) {
      place.selectedFile = model.files.first?.filename
    }
  }

  // MARK: Checks

  @ViewBuilder
  private var checks: some View {
    if context == .column {
      DuoLocalFoldReader { fold, size, _ in
        // Beside the check only when both fit; a single page pushes it. The
        // list keeps its slot either way, and with it its place.
        let sideBySide = family == .wide && size.width >= 460
        HStack(spacing: 0) {
          checksList(selecting: sideBySide)
            .frame(maxWidth: sideBySide ? min(300, size.width * 0.45) : .infinity)
          if sideBySide {
            DuoSeam(axis: .vertical, foldRect: sideBySideRect(fold))
            checkPane.frame(maxWidth: .infinity)
          }
        }
      }
      .ignoresSafeArea(.container, edges: .bottom)
      .onAppear { selectFirstCheckIfNeeded() }
      .onChange(of: model.checks.map(\.id)) { _, _ in selectFirstCheckIfNeeded() }
    } else {
      checksList(selecting: false)
    }
  }

  private func checksList(selecting: Bool) -> some View {
    ListPlaceKeeper(place: place.checks.list, rows: { prChecksInListOrder(model.checks) }) { _, onScreen in
      List {
        // Checks are what goes stale while GitHub is rate limited: say so here too.
        ForEach(model.notices.filter { $0.id == "github-rate-limited" }) { notice in
          Section {
            ADEFlatInlineNotice(message: notice.message)
              .adeFlatRow(separator: .hidden)
          }
        }
        PrChecksSections(
          checks: model.checks,
          verifySummaries: model.verifySummaries,
          headSha: model.headSha,
          overallChecksStatus: model.overallChecksStatus,
          checksReason: model.checksReason,
          missingRequired: model.missingRequired,
          actionRuns: model.actionRuns,
          deployments: model.deployments,
          canRerun: model.canRerun,
          onRerun: actions.rerun,
          isLoading: model.checksLoading,
          unavailableMessage: model.checksUnavailableMessage,
          onRetry: actions.retry,
          selection: selecting ? $place.selectedCheck : nil,
          place: place.checks,
          onScreen: onScreen
        )
      }
      .adeFlatList()
      .listSectionSpacing(.compact)
      .refreshable { await actions.refresh() }
      .modifier(PrRowDockOverlay(
        // Checks has no vertical side-dock, so keep the row dock available in
        // non-selecting Checks whenever the PR is ready (even if Overview already
        // measured a wide pane for its own vertical dock).
        enabled: (showsRowDock || (isReady && context == .pane)) && !selecting,
        compactEdgeRail: duo.hasEdgeRail,
        hasEdgeBar: duo.hasEdgeBar
      ) { rowDock })
    }
  }

  @ViewBuilder
  private var checkPane: some View {
    if let check = model.checks.first(where: { $0.id == place.selectedCheck }) {
      List {
        PrCheckDetailSections(check: check, match: prActionJob(for: check, in: model.actionRuns))
      }
      .adeFlatList()
      .id(check.id)
    } else {
      ContentUnavailableView("No check selected", systemImage: "checkmark.seal")
    }
  }

  /// The first failing check, else the first running one, else the first.
  private func selectFirstCheckIfNeeded() {
    guard place.selectedCheck == nil || !model.checks.contains(where: { $0.id == place.selectedCheck }) else { return }
    let kinds: [PrCheckConclusionKind] = [.failure, .pending, .success, .neutral]
    for kind in kinds {
      if let check = model.checks.first(where: { prCheckConclusionKind($0) == kind }) {
        place.selectedCheck = check.id
        return
      }
    }
    place.selectedCheck = nil
  }

  private func sideBySideRect(_ fold: DuoFold) -> CGRect? {
    if case .sideBySide(let rect) = fold { return rect }
    return nil
  }

  private func stackedRect(_ fold: DuoFold) -> CGRect? {
    if case .stacked(let rect) = fold { return rect }
    return nil
  }

  // MARK: Cards

  private var reviewers: [PrDuoReviewer] {
    prDuoReviewers(detail: model.detail, reviews: model.reviews)
  }

  private func toggle(_ item: PrDuoDock) {
    ADEHaptics.light()
    dock = dock == item ? nil : item
  }

  /// A confirmation can only present once the card has gone.
  private func afterClosingCard(_ action: @escaping () -> Void) {
    dock = nil
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(400))
      action()
    }
  }

  private func runStep(_ action: PrNextStepAction) {
    switch action {
    case .deleteBranch:
      afterClosingCard { actions.runStep(.deleteBranch) }
    case .requestReview:
      dock = .reviewers
    case .fixChecks:
      dock = nil
      tab = .checks
    case .addressFeedback, .fixThreads:
      dock = nil
      tab = .overview
    default:
      actions.runStep(action)
    }
  }

  @ViewBuilder
  private func card(_ item: PrDuoDock) -> some View {
    switch item {
    case .merge:
      PrDuoMergeCard(
        step: model.step,
        mergeStatus: model.mergeStatus,
        busyLabel: model.busyLabel,
        stack: model.stack,
        isDraft: model.isDraft,
        mergedSummary: model.mergedSummary,
        method: $mergeMethod,
        canMergeAnyway: model.canMergeAnyway,
        canArchiveLane: model.canArchiveLane,
        label: actions.stepLabel,
        isAvailable: actions.stepAvailable,
        onRun: runStep,
        onMerge: actions.merge,
        onMergeAnyway: { afterClosingCard(actions.mergeAnyway) },
        onStackMerge: { afterClosingCard(actions.stackMerge) },
        onArchiveLane: { afterClosingCard(actions.archiveLane) },
        onChip: { chip in
          switch chip.id {
          case "checks": runStep(.fixChecks)
          case "threads", "review": runStep(.fixThreads)
          default: break
          }
        },
        cleanupLabel: actions.cleanupLabel,
        mergeBlockedReason: model.mergeBlockedReason,
        allowedMethods: model.allowedMergeMethods
      )
    case .comment:
      PrDuoCommentCard(
        canReview: model.canReview,
        canComment: model.canComment,
        isBusy: model.busyLabel != nil,
        draft: $place.commentDraft,
        onComment: { body in
          actions.comment(body)
          place.commentDraft = ""
          dock = nil
        },
        onReview: { event, body in
          actions.review(event, body)
          dock = nil
        }
      )
    case .reviewers:
      PrDuoReviewersCard(
        reviewers: reviewers,
        canRequest: model.canAct,
        draft: $place.reviewerDraft,
        onRequest: actions.requestReviewers
      )
    case .labels:
      PrDuoLabelsCard(
        labels: model.detail?.labels ?? [],
        canEdit: model.canEditMetadata,
        draft: $place.labelDraft,
        onSet: actions.setLabels
      )
    case .assignees:
      PrDuoAssigneesCard(assignees: model.detail?.assignees ?? [])
    }
  }
}

private struct PrDockCardPopover<Card: View>: ViewModifier {
  @Binding var isPresented: Bool
  let arrowEdge: Edge
  @ViewBuilder let card: () -> Card

  func body(content: Content) -> some View {
    content.popover(isPresented: $isPresented, arrowEdge: arrowEdge) { card() }
  }
}

private struct PrRowDockOverlay<Dock: View>: ViewModifier {
  let enabled: Bool
  let compactEdgeRail: Bool
  let hasEdgeBar: Bool
  @ViewBuilder let dock: () -> Dock

  func body(content: Content) -> some View {
    content
      // Rows scroll clear of the dock's row along the bottom.
      .contentMargins(.bottom, enabled ? 84 : 24, for: .scrollContent)
      .overlay(alignment: .bottom) {
        if enabled {
          dock()
            // Beside the edge bar (a Work chat's pane, the PRs tab, the
            // closed display) the row's capsules end on the rail's bottom
            // line, level with the composer (8 = the row's own pad).
            .duoEdgeBarAlignedBottom(contentBottomPadding: 8)
            // The closed display's rail: the same line, from the window's
            // bottom edge (a Work chat's composer does the same).
            .padding(.bottom, compactEdgeRail && !hasEdgeBar ? DuoEdgeBar.bottomInset - 8 : 0)
            .ignoresSafeArea(.container, edges: compactEdgeRail && !hasEdgeBar ? .bottom : [])
        }
      }
  }
}
