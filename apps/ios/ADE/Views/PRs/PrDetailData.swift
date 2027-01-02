import SwiftUI

// What one PR's page shows and where it was left. Both outlive the view: a
// fold, a turn into another layout or a second visit builds the page again,
// and it draws the same thing on its first frame.

/// Edits the person has saved here and GitHub has not confirmed yet. They are
/// drawn over what was last read, so a refresh that started before the edit
/// never brings the old text back.
struct PrDetailEdits: Equatable {
  var title: String?
  var body: String?
  var labels: [PrLabel]?
  /// Comment text by the comment's GitHub id.
  var comments: [Int: String] = [:]

  var isEmpty: Bool { self == PrDetailEdits() }

  /// The copy with these edits made in it.
  func applied(to snapshot: PullRequestSnapshot?) -> PullRequestSnapshot? {
    guard !isEmpty, var next = snapshot else { return snapshot }
    if let title { next.detail?.title = title }
    if let body { next.detail?.body = body }
    if let labels { next.detail?.labels = labels }
    if !comments.isEmpty {
      for index in next.comments.indices {
        guard let id = next.comments[index].githubId, let text = comments[id] else { continue }
        next.comments[index].body = text
      }
    }
    return next
  }

  /// The edits in the parts a read could not get.
  func inParts(_ parts: [String]) -> PrDetailEdits {
    var left = self
    if !parts.contains("detail") {
      left.title = nil
      left.body = nil
      left.labels = nil
    }
    if !parts.contains("comments") { left.comments = [:] }
    return left
  }

  /// Forgets the edits of one save, unless a later one replaced them.
  mutating func remove(_ saved: PrDetailEdits) {
    if saved.title != nil, title == saved.title { title = nil }
    if saved.body != nil, body == saved.body { body = nil }
    if saved.labels != nil, labels == saved.labels { labels = nil }
    for (id, text) in saved.comments where comments[id] == text { comments[id] = nil }
  }
}

/// The loaded state of one PR.
@MainActor
final class PrDetailData: ObservableObject {
  let prId: String
  let requestedRepoScope: PrDetailRouteScope?

  @Published var pr: PullRequestListItem?
  @Published var githubItem: GitHubPrListItem?
  /// As it was read. Screens draw `shownSnapshot`.
  @Published var snapshot: PullRequestSnapshot?
  @Published var reviewThreads: [PrReviewThread] = []
  @Published var actionRuns: [PrActionRun] = []
  @Published var activityEvents: [PrActivityEvent] = []
  @Published var deployments: [PrDeployment] = []
  @Published var capabilities: PrActionCapabilities?
  @Published var unavailableDetailParts: [String] = []
  @Published var errorMessage: String?
  @Published var hasLoadedLiveSidecars = false
  @Published var hasAttemptedInitialLoad = false
  /// A read with the computer connected has ended, whatever its result.
  @Published var hasAttemptedLiveLoad = false
  @Published var isRefreshingSnapshot = false
  /// How many `reload`s are running: the page of a fold starts its own before
  /// the one it replaces has ended.
  @Published var loadsInFlight = 0
  @Published private(set) var edits = PrDetailEdits()

  /// Fallback list item synthesized from the GitHub item + snapshot when the
  /// PR has no lane-PR row. Cached so `currentPr` stops allocating per access.
  @Published private(set) var synthesizedPr: PullRequestListItem?
  /// The description with bot blocks and HTML comments removed.
  @Published private(set) var cleanedDescription = ""
  /// The Overview history (open threads, pushes, bot digests, people, events),
  /// rebuilt once per data change, never inside `body`.
  @Published private(set) var digest: PrConversationDigest = .empty
  @Published private(set) var threadsById: [String: PrReviewThread] = [:]
  /// The reviews of DAEX Verify, newest first, read by `derive()`.
  var verifySummaries: [PrVerifyPayload] { digest.verifySummaries }

  /// The checks were read again without the status, so they can be for a commit
  /// it does not know. The next full read, at the latest when they end, clears it.
  @Published var checksAreNewerThanStatus = false
  /// The commit the checks are for, or nil when the status may name another.
  var checksHeadSha: String? {
    checksAreNewerThanStatus || unavailableDetailParts.contains("status") ? nil : snapshot?.status?.headSha
  }

  /// The page opened on a copy of an earlier full load.
  private(set) var seededFromWarmCache = false
  /// Merged PRs on archived lanes are left out of the bounded snapshot
  /// hydration; the host sends their snapshot on request, once per visit.
  var didRequestSnapshotOnDemand = false
  /// The initial `prsRemoteRevision` seen when this page mounted and the last
  /// revision successfully applied, so a `prs_updated` webhook even during the
  /// first startup load forces a newer request (`minRemoteRevision`).
  var initialPrsRemoteRevision: Int?
  var lastObservedPrsRemoteRevision = -1
  /// Orders the reads: one asked for before an edit can end after the one that
  /// has the edit.
  private(set) var readsStarted = 0
  private var newestReadShown = 0
  /// See `refuseReads`.
  private var newestReadRefused = 0

  /// How long a warm detail cache entry is considered fresh. Within this window
  /// a PR projection bump renders from cache without re-firing the cold sidecar
  /// fan-out. The pull-to-refresh and explicit retry paths bypass this.
  static let detailFreshnessWindow: TimeInterval = 25

  init(prId: String, requestedRepoOwner: String?, requestedRepoName: String?, sync: SyncService) {
    self.prId = prId
    requestedRepoScope = Self.repoScope(prId: prId, owner: requestedRepoOwner, name: requestedRepoName)
    seed(from: sync)
  }

  private static func repoScope(prId: String, owner: String?, name: String?) -> PrDetailRouteScope? {
    let coordinates = prGitHubCoordinates(fromRouteId: prId)
    return PrDetailRouteScope(repoOwner: owner ?? coordinates?.repoOwner, repoName: name ?? coordinates?.repoName)
  }

  // MARK: Kept pages

  /// A PR holds every patch and comment, so only a few stay whole; older ones
  /// open from their saved copy.
  private static let shortlist = ScreenMemoryShortlist(limit: 6)

  /// The page's data as it was left, or a new one from the saved copy.
  static func opening(
    prId: String,
    requestedRepoOwner: String?,
    requestedRepoName: String?,
    sync: SyncService
  ) -> PrDetailData {
    let screen = "pr-detail:\(prId)"
    let scope = sync.screenScope
    if let data = ScreenMemory.shared.value(screen, scope: scope, as: PrDetailData.self),
      data.hasPrDetailData,
      data.requestedRepoScope == repoScope(prId: prId, owner: requestedRepoOwner, name: requestedRepoName)
    {
      shortlist.store(data, screen, scope: scope)
      return data
    }
    let data = PrDetailData(prId: prId, requestedRepoOwner: requestedRepoOwner, requestedRepoName: requestedRepoName, sync: sync)
    shortlist.store(data, screen, scope: scope)
    return data
  }

  // MARK: The route

  var routedGitHubCoordinates: (repoOwner: String, repoName: String, githubPrNumber: Int)? {
    prGitHubCoordinates(fromRouteId: prId)
  }

  var routedPrNumber: Int? {
    routedGitHubCoordinates?.githubPrNumber ?? Self.prNumber(fromRouteId: prId)
  }

  private static func prNumber(fromRouteId routeId: String) -> Int? {
    let prefix = "github-pr-number:"
    guard routeId.hasPrefix(prefix) else { return nil }
    return Int(routeId.dropFirst(prefix.count))
  }

  var hasPrDetailData: Bool {
    if pr != nil { return true }
    guard let route = routedGitHubCoordinates else { return githubItem != nil || snapshot != nil }
    if let githubItem {
      guard githubItem.githubPrNumber == route.githubPrNumber else { return false }
      if !hasRedirectedRepository { return true }
    }
    // GitHub redirects old repository names. Both parts of the response
    // must identify the pasted route before we display a different name.
    return snapshot?.detail?.prId.caseInsensitiveCompare(prId) == .orderedSame
      && snapshot?.status?.prId.caseInsensitiveCompare(prId) == .orderedSame
  }

  func matchesRoute(_ item: GitHubPrListItem) -> Bool {
    prSyntheticGitHubId(for: item).caseInsensitiveCompare(prId) == .orderedSame
  }

  var hasRedirectedRepository: Bool {
    guard routedGitHubCoordinates != nil, let githubItem else { return false }
    return !matchesRoute(githubItem)
  }

  /// A lane can still be recorded under the old name after a redirect.
  /// Modern hosts can verify the route before it can act on a PR or lane.
  /// `link` is the state to go by: the link's own while reading, the presented
  /// one for what the page shows and offers.
  func isWaitingForRouteVerification(_ sync: SyncService, link: RemoteConnectionState? = nil) -> Bool {
    routedGitHubCoordinates != nil && !hasLoadedLiveSidecars
      && (link ?? sync.connectionState) == .connected && sync.projectHostIsLive
      && sync.supportsRemoteAction("prs.getMobileGithubDetail")
  }

  // MARK: The order of reads

  /// Call in the same turn the read is asked for.
  func startRead() -> Int {
    readsStarted += 1
    return readsStarted
  }

  /// False when the answer of a later read is on the page already.
  func isNewestAnswer(_ read: Int) -> Bool {
    guard read > newestReadRefused, read >= newestReadShown else { return false }
    newestReadShown = read
    return true
  }

  /// The read that followed a save failed: an answer asked for before the save
  /// still has the old text and must not bring it back.
  func refuseReads(upTo read: Int) {
    newestReadRefused = max(newestReadRefused, read)
  }

  func showsAnswer(after read: Int) -> Bool { newestReadShown > read }

  // MARK: The first frame

  /// Fills the page before its first frame: a full copy kept in memory, else
  /// the database's copy, else what the PR list knows of it.
  private func seed(from sync: SyncService) {
    if let entry = sync.prDetailWarmEntry(for: prId),
      prDetailWarmEntryMatchesRequestedScope(entry, requestedRepoScope: requestedRepoScope),
      routedGitHubCoordinates == nil || entry.verifiedGitHubId?.caseInsensitiveCompare(prId) == .orderedSame
    {
      seededFromWarmCache = true
      githubItem = entry.githubItem
      snapshot = entry.snapshot
      reviewThreads = entry.reviewThreads
      actionRuns = entry.actionRuns
      activityEvents = entry.activityEvents
      deployments = entry.deployments
      capabilities = entry.capabilities
      unavailableDetailParts = entry.unavailableParts
      // Treat the cache as a successful prior load so the UI shows content (not
      // the skeleton/unavailable states) while the background refresh runs.
      hasAttemptedInitialLoad = true
      // Only suppress the cold sidecar fan-out when the cached entry is still
      // FRESH and complete (has a real detail and no unavailable parts). A stale
      // or partial entry seeds the visuals for an instant render but leaves
      // `hasLoadedLiveSidecars == false`, so the page performs a full refresh.
      if entry.snapshot?.detail != nil,
        entry.unavailableParts.isEmpty,
        sync.prDetailWarmEntryIsFresh(for: prId, within: Self.detailFreshnessWindow)
      {
        hasLoadedLiveSidecars = true
      }
      if !isWaitingForRouteVerification(sync) { pr = entry.pr }
      derive()
      return
    }
    // Title, state, author, branches and diff stats from the cached GitHub PR
    // list, so the first frame has real metadata even for a PR never opened.
    githubItem = sync.cachedGitHubPrItem(
      prId: prId,
      repoOwner: requestedRepoScope?.repoOwner,
      repoName: requestedRepoScope?.repoName,
      prNumber: routedPrNumber
    )
    seedSavedCopy(from: sync)
    derive()
  }

  private func seedSavedCopy(from sync: SyncService) {
    guard !isWaitingForRouteVerification(sync), !hasRedirectedRepository else { return }
    let prId = self.prId
    let number = routedPrNumber
    let item = githubItem
    let scope = requestedRepoScope
    guard let (row, saved) = sync.firstFrameRead({ database -> (PullRequestListItem?, PullRequestSnapshot?) in
      let row = prDetailRouteListItem(
        from: database.fetchPullRequestListItems(),
        prId: prId,
        requestedPrNumber: number,
        githubItem: item,
        requestedRepoOwner: scope?.repoOwner,
        requestedRepoName: scope?.repoName
      )
      let savedId = row?.id ?? (number == nil ? prId : nil)
      return (row, savedId.flatMap { database.fetchPullRequestSnapshot(prId: $0) })
    })?.value else { return }
    pr = row
    if row != nil {
      githubItem = nil
      snapshot = saved
    } else if routedGitHubCoordinates == nil {
      snapshot = saved
    }
  }

  // MARK: What is drawn

  /// The snapshot with the edits still on their way drawn in.
  var shownSnapshot: PullRequestSnapshot? {
    edits.applied(to: snapshot)
  }

  /// The PR as a list row: the real one, or one made from what is known.
  func shownPr(remoteLaneLink: PrRemoteLaneLink?, waitingForRouteVerification: Bool) -> PullRequestListItem {
    var shown = pr ?? synthesizedPr ?? Self.placeholder(for: self)
    // No PR row here, but another machine holds this PR's lane: lane calls
    // made with its namespaced id go to that machine.
    if pr == nil, let remoteLaneLink, shown.laneId.isEmpty, !waitingForRouteVerification, !hasRedirectedRepository {
      shown.laneId = remoteLaneLink.laneId
      shown.laneName = remoteLaneLink.laneName
    }
    if let title = edits.title { shown.title = title }
    return shown
  }

  private static func placeholder(for data: PrDetailData) -> PullRequestListItem {
    let githubItem = data.githubItem
    let snapshot = data.snapshot
    let detail = snapshot?.detail
    let status = snapshot?.status
    let filesPopulated = snapshot?.hasPopulatedArrayPart("files") == true
    let files = snapshot?.files ?? []
    let additions = filesPopulated ? files.reduce(0) { $0 + $1.additions } : (githubItem?.additions ?? 0)
    let deletions = filesPopulated ? files.reduce(0) { $0 + $1.deletions } : (githubItem?.deletions ?? 0)
    // The address is known before the PR loads, so "Open in GitHub" works for
    // one that does not load.
    let routeUrl = data.routedGitHubCoordinates.flatMap {
      prGitHubUrl(repoOwner: $0.repoOwner, repoName: $0.repoName, githubPrNumber: $0.githubPrNumber)
    }
    return PullRequestListItem(
      id: data.prId,
      laneId: "",
      laneName: nil,
      projectId: "",
      repoOwner: githubItem?.repoOwner ?? data.requestedRepoScope?.repoOwner ?? "",
      repoName: githubItem?.repoName ?? data.requestedRepoScope?.repoName ?? "",
      githubPrNumber: githubItem?.githubPrNumber ?? data.routedPrNumber ?? 0,
      githubUrl: githubItem?.githubUrl ?? routeUrl?.absoluteString ?? "",
      title: githubItem?.title ?? detail?.title ?? data.routedPrNumber.map { "Pull request #\($0)" } ?? "Pull request",
      state:
        detail?.isDraft == true || githubItem?.isDraft == true
          ? "draft"
          : (githubItem?.state ?? status?.state ?? "open"),
      baseBranch: githubItem?.baseBranch ?? "",
      headBranch: githubItem?.headBranch ?? "",
      checksStatus: status?.checksStatus ?? "none",
      reviewStatus: status?.reviewStatus ?? "none",
      additions: additions,
      deletions: deletions,
      lastSyncedAt: nil,
      createdAt: githubItem?.createdAt ?? "",
      updatedAt: githubItem?.updatedAt ?? "",
      adeKind: githubItem?.adeKind,
      linkedGroupId: githubItem?.linkedGroupId,
      linkedGroupType: nil,
      linkedGroupName: nil,
      linkedGroupPosition: nil,
      linkedGroupCount: 0,
      workflowDisplayState: githubItem?.workflowDisplayState,
      cleanupState: githubItem?.cleanupState,
      stack: githubItem?.stack,
      checksReason: status?.checksReason,
      checksMissingRequired: status?.checksMissingRequired
    )
  }

  private struct Source: Equatable {
    var pr: PullRequestListItem?
    var githubItem: GitHubPrListItem?
    var snapshot: PullRequestSnapshot?
    var reviewThreads: [PrReviewThread]
    var activityEvents: [PrActivityEvent]
  }
  private var derivedFrom: Source?

  /// Rebuilds every render-path-expensive derived model, when what it is made
  /// of changed. Call in the same turn as any change of `pr` / `githubItem` /
  /// `snapshot` / `reviewThreads` / `activityEvents`: a page drawn between the
  /// two shows a description or a history that is not the PR's.
  func derive() {
    let source = Source(
      pr: pr,
      githubItem: githubItem,
      snapshot: shownSnapshot,
      reviewThreads: reviewThreads,
      activityEvents: activityEvents
    )
    guard source != derivedFrom else { return }
    derivedFrom = source
    let placeholder = pr == nil ? Self.placeholder(for: self) : nil
    synthesizedPr = placeholder
    let cleaned = prCleanBody(source.snapshot?.detail?.body)
    cleanedDescription = cleaned.body
    let inputs = prDigestInputs(
      pr: pr ?? placeholder ?? Self.placeholder(for: self),
      snapshot: source.snapshot,
      reviewThreads: reviewThreads,
      activity: activityEvents,
      bodySections: cleaned.sections
    )
    digest = buildPrConversationDigest(commits: inputs.commits, entries: inputs.entries, story: inputs.story)
    threadsById = Dictionary(reviewThreads.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  }

  // MARK: Edits on their way

  /// Draws an edit at once. What it returns names this save's edits.
  func show(_ edit: (inout PrDetailEdits) -> Void) -> PrDetailEdits {
    edit(&edits)
    var saved = PrDetailEdits()
    edit(&saved)
    derive()
    return saved
  }

  /// The edits are on GitHub. Where the read that followed failed, or could not
  /// get the part an edit is in, what was typed becomes the copy: it is what
  /// GitHub has. True then: the saved copy still has the old text.
  func settle(_ saved: PrDetailEdits, readBack: Bool) -> Bool {
    let unread = readBack ? saved.inParts(unavailableDetailParts) : saved
    if !unread.isEmpty {
      snapshot = unread.applied(to: snapshot)
      if let title = unread.title {
        pr?.title = title
        githubItem?.title = title
      }
    }
    edits.remove(saved)
    derive()
    return !unread.isEmpty
  }

  /// The edits did not reach GitHub: what was there before is drawn again.
  func drop(_ saved: PrDetailEdits) {
    edits.remove(saved)
    derive()
  }

  func warmEntry(verifiedGitHubId: String?) -> PrDetailWarmEntry {
    PrDetailWarmEntry(
      pr: pr,
      githubItem: githubItem,
      snapshot: snapshot,
      reviewThreads: reviewThreads,
      actionRuns: actionRuns,
      activityEvents: activityEvents,
      deployments: deployments,
      capabilities: capabilities,
      unavailableParts: unavailableDetailParts,
      loadedAt: Date(),
      verifiedGitHubId: verifiedGitHubId
    )
  }
}

// MARK: - The place

/// Where one PR's page was left, and what was typed into it.
@MainActor
final class PrDetailPlace: ObservableObject {
  @Published var tab: PrDetailTab
  @Published var editor: PrDetailEditorSheet?
  /// Why the last save of `editor` failed, said inside the sheet.
  @Published private(set) var editorError: String?
  /// The text a failed save gives back to its sheet.
  private(set) var editorDraft: String?
  private(set) var editorReviewEvent: PrReviewEventOption = .comment

  let page = PrPagePlace()
  let surface: Surface

  /// Where a PR shows. Two of them can have the same PR open, each at its own
  /// place.
  enum Surface: String {
    /// The PRs tab.
    case page
    /// A chat's own PR: its tools pane, or its sheet on a phone.
    case chat
    /// The sheet of a link in a chat.
    case link
  }

  init(tab: PrDetailTab = .overview, surface: Surface = .page) {
    self.tab = tab
    self.surface = surface
  }

  private static func screen(_ prId: String, _ surface: Surface) -> String {
    "pr-place:\(surface.rawValue):\(prId)"
  }

  /// The PR's place as it was left.
  static func opening(prId: String, surface: Surface, tab: PrDetailTab, scope: String) -> PrDetailPlace {
    let screen = screen(prId, surface)
    if let place = ScreenMemory.shared.value(screen, scope: scope, as: PrDetailPlace.self) { return place }
    let place = PrDetailPlace(tab: tab, surface: surface)
    ScreenMemory.shared.store(place, screen, scope: scope)
    return place
  }

  /// The person opened the PR from a list or a link: it starts at `tab`, at
  /// the top. What they typed and did not send stays.
  static func startOver(prId: String, surface: Surface, tab: PrDetailTab, scope: String) {
    let screen = screen(prId, surface)
    guard let place = ScreenMemory.shared.value(screen, scope: scope, as: PrDetailPlace.self) else { return }
    let fresh = PrDetailPlace(tab: tab, surface: surface)
    fresh.editor = place.editor
    fresh.editorError = place.editorError
    fresh.editorDraft = place.editorDraft
    fresh.editorReviewEvent = place.editorReviewEvent
    fresh.page.commentDraft = place.page.commentDraft
    fresh.page.reviewerDraft = place.page.reviewerDraft
    fresh.page.labelDraft = place.page.labelDraft
    ScreenMemory.shared.store(fresh, screen, scope: scope)
  }

  func edit(_ sheet: PrDetailEditorSheet) {
    editorDraft = nil
    editorError = nil
    editorReviewEvent = .comment
    editor = sheet
  }

  /// Opens the sheet of a save that failed again, with what was typed.
  func giveBack(_ sheet: PrDetailEditorSheet, text: String, event: PrReviewEventOption = .comment, error: String) {
    // Another sheet is up: the message alone, never over what is being typed.
    guard editor == nil else { return }
    editorDraft = text
    editorError = error
    editorReviewEvent = event
    editor = sheet
  }
}

/// The page's own state: what is selected, open and typed on it.
@MainActor
final class PrPagePlace: ObservableObject {
  @Published var commentDraft = ""
  @Published var reviewerDraft = ""
  @Published var labelDraft = ""
  @Published var selectedFile: String?
  @Published var selectedCheck: String?

  let overview = PrOverviewPlace()
  let files = ListPlace()
  let checks = PrChecksPlace()
  let diffs = PrDiffPlaces()
}

/// What is unfolded on the Overview, and the row it is scrolled to.
@MainActor
final class PrOverviewPlace: ObservableObject {
  @Published var expandedBots: Set<String> = []
  @Published var expandedEntries: Set<String> = []
  @Published var descriptionExpanded = false
  @Published var verify = PrVerifyFolds()

  let list = ListPlace()
}

/// Whether the passed checks are unfolded, and the check the list is scrolled to.
@MainActor
final class PrChecksPlace: ObservableObject {
  @Published var passedExpanded = false
  @Published var verify = PrVerifyFolds()

  let list = ListPlace()
}

/// How far each file's diff is scrolled, from its first line: the name above
/// it wraps differently at another width.
@MainActor
final class PrDiffPlaces {
  var fromFirstLine: [String: CGFloat] = [:]
}

// MARK: - Inputs

/// Everything outside the PR's own data that its page draws from `SyncService`.
/// A field the page reads and this does not carry goes stale on screen.
struct PrDetailInputs: Equatable {
  var isLive: Bool
  var showsLive: Bool
  var isConnecting: Bool
  var isHostUnreachable: Bool
  var availableLanes: [LaneSummary]
  var remoteLaneLink: PrRemoteLaneLink?
  var machineContext: PrMachineContext
  /// The computer of the PR's lane while it is off: merge and the lane's
  /// actions wait for it.
  var offlineMachineName: String?
  var embedded: Bool
  var busyLabel: String?
  var projectKey: String?
  var projectRepo: GitHubRepoRef?
  var projectionRevision: Int
  var remoteRevision: Int
  var writeLogin: String?
  /// The host's answers for every action the page offers, in one order.
  var supports: [Bool]
  var laneRestsOnCloud: Bool
  var deletesCloudLane: Bool

  private static let actions = [
    "prs.getMobileGithubDetail", "prs.rerunChecks", "prs.addComment", "prs.createLaneFromPrBranch",
    "prs.linkToLane", "prs.setDraft", "prs.setAutoMerge",
  ]

  @MainActor
  init(
    sync: SyncService,
    data: PrDetailData,
    availableLanes: [LaneSummary],
    remoteLaneLink: PrRemoteLaneLink?,
    machineContext: PrMachineContext,
    embedded: Bool
  ) {
    isLive = sync.connectionState == .connected && sync.projectHostIsLive
    showsLive = sync.presentedLink.showsLive && sync.projectHostIsLive
    isConnecting = sync.presentedConnectionState == .connecting
    isHostUnreachable = sync.presentedConnectionState.isHostUnreachable
    self.availableLanes = availableLanes
    self.remoteLaneLink = remoteLaneLink
    self.machineContext = machineContext
    self.embedded = embedded
    busyLabel = sync.prActionLabel(forKey: "pr-detail:\(data.prId)")
    projectKey = sync.activeProjectId ?? sync.activeAccountProjectId
    projectRepo = data.routedGitHubCoordinates == nil ? nil : sync.cachedGitHubPullRequestSnapshot()?.repo
    projectionRevision = sync.prsProjectionRevision
    remoteRevision = sync.prsRemoteRevision
    writeLogin = sync.githubWriteLogin
    supports = Self.actions.map { sync.supportsRemoteAction($0) } + [
      sync.supportsPullRequestReactions, sync.supportsPullRequestCommentEdit, sync.supportsStackLayeredBypass,
    ]
    let laneId = nonEmptyTrimmed(data.pr?.laneId) ?? remoteLaneLink?.laneId
    laneRestsOnCloud = laneId.map { ADE.laneRestsOnCloud($0, sync: sync) } ?? false
    deletesCloudLane = laneId.map { cloudLaneDeleteTarget(laneId: $0, laneName: "", sync: sync) != nil } ?? false
    offlineMachineName = machineContext.offlineMachineName(forLaneId: laneId)
    // A PR in a chat's pane comes with no list of machines.
    if offlineMachineName == nil, let remoteLaneLink,
       sync.machineFleet?.machine(for: remoteLaneLink.machineKey)?.showsOffline == true {
      offlineMachineName = remoteLaneLink.machineName
    }
  }
}
