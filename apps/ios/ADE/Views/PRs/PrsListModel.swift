import SwiftUI

/// Where the PRs tab was left. Kept across a fold, a turn and a launch.
struct PrsTabRoute: Codable, Equatable {
  /// The open PR: its row on this phone, or its GitHub address as a route id.
  var prId: String?
  /// The open PR's number when it is read straight from GitHub instead.
  var directNumber: Int?
  /// The repository the open PR was picked from.
  var repoOwner: String?
  var repoName: String?
  /// The part of the PR that is on screen; nil is the Overview.
  var tab: String?

  var detailTab: PrDetailTab { tab.flatMap(PrDetailTab.init(rawValue:)) ?? .overview }
}

/// A PR read straight from GitHub.
struct PrDirectSelection: Hashable {
  let repo: GitHubDirectRepoRef
  let number: Int
}

/// The page over the PR list in the phone's stack. It comes from the tab's
/// route, so the phone and the split always show the same PR.
enum PrsStackPage: Hashable {
  case pr(String)
  case direct(PrDirectSelection)
}

/// The PRs tab's rows and what is open in it.
///
/// It opens on what this phone already knows: the rows it last showed for the
/// project, else the phone's own database and the saved GitHub list. Reads
/// replace those rows in place.
@MainActor
final class PrsListModel: ObservableObject {
  /// The tab as it was left in one project.
  private struct Shown {
    var prs: [PullRequestListItem]
    var lanes: [LaneSummary]
    var mobileSnapshot: PrMobileSnapshot?
    var githubSnapshot: GitHubPrSnapshot?
    var externalHistoryLoaded: Bool
    var historyPageLimit: Int
    var route: PrsTabRoute
    var place: ListPlace
  }

  private static let memoryKey = "prs-list"
  static let firstHistoryPageLimit = 2

  private let sync: SyncService
  /// The project the rows belong to (`SyncService.screenScope`).
  private(set) var scope: String
  /// The folder behind that project. The same folder under another project id
  /// is the same project: its rows and its place stay.
  private var folder: String?

  @Published var prs: [PullRequestListItem] = [] { didSet { remember() } }
  @Published var lanes: [LaneSummary] = [] { didSet { remember() } }
  @Published var mobileSnapshot: PrMobileSnapshot? { didSet { remember() } }
  @Published var githubSnapshot: GitHubPrSnapshot? { didSet { remember() } }
  /// The phone's own rows have been read: until then the list never says that
  /// there are none.
  @Published private(set) var hasRead = false
  @Published var externalHistoryLoaded = false
  @Published var historyPageLimit = PrsListModel.firstHistoryPageLimit
  // Set synchronously on the main actor before any awaited fetch so concurrent
  // callers (the category filter and the projection reload) do not issue
  // duplicate `fetchGitHubPullRequestSnapshot(includeExternalClosed: true)`
  // requests.
  @Published var isLoadingExternalHistory = false
  @Published private(set) var route = PrsTabRoute() {
    didSet {
      guard route != oldValue else { return }
      AppRestorationStore.shared.setRoute(route == PrsTabRoute() ? nil : route, for: .prs, scope: scope)
      remember()
    }
  }
  /// Bumped on every PR row activation so tapping the already-selected PR in a
  /// portrait overlay still dismisses the list overlay.
  @Published private(set) var selectionTaps = 0
  /// The repository whose list from GitHub took the place of the machine's
  /// rows. It keeps it until the computer is back: every retry of the link
  /// passes through "connecting".
  @Published var directListRepo: String?
  /// The list's top row, for a list that is built again after a fold.
  private(set) var place = ListPlace()

  init(sync: SyncService) {
    self.sync = sync
    scope = sync.screenScope
    folder = sync.openFolderKey
    showScope()
  }

  /// Another project is open: its rows as they were last shown, never the ones
  /// of the project before. False when it is the same project under a new id.
  @discardableResult
  func adopt(scope next: String) -> Bool {
    guard next != scope else { return false }
    scope = next
    let previous = folder
    folder = sync.openFolderKey
    if folder != nil, folder == previous {
      place.keep(as: .prsList, scope: scope)
      remember()
      return false
    }
    showScope()
    return true
  }

  private func showScope() {
    let shown: Shown? = ScreenMemory.shared.value(Self.memoryKey, scope: scope)
    // First: every row below is remembered with the place and the route.
    hasRead = false
    place = shown?.place ?? ListPlace()
    place.keep(as: .prsList, scope: scope)
    route = Self.keptRoute(scope: scope, shown: shown)
    externalHistoryLoaded = shown?.externalHistoryLoaded ?? false
    historyPageLimit = shown?.historyPageLimit ?? Self.firstHistoryPageLimit
    isLoadingExternalHistory = false
    directListRepo = nil
    mobileSnapshot = shown?.mobileSnapshot
    githubSnapshot = shown?.githubSnapshot ?? sync.cachedGitHubPullRequestSnapshot()
    let saved = shown.map { ($0.prs, $0.lanes) }
      ?? sync.firstFrameRead { ($0.fetchPullRequestListItems(), $0.fetchLanes(includeArchived: false)) }?.value
    prs = saved?.0 ?? []
    lanes = saved?.1 ?? []
    hasRead = saved != nil
    remember()
  }

  /// The saved route first: it moves with the project when a computer's copy
  /// of it opens, and the rows kept in memory do not.
  private static func keptRoute(scope: String, shown: Shown?) -> PrsTabRoute {
    AppRestorationStore.shared.route(.prs, scope: scope) ?? shown?.route ?? PrsTabRoute()
  }

  /// The tab opens on a PR, not on its list.
  static func opensOnPage(_ sync: SyncService) -> Bool {
    let scope = sync.screenScope
    let route = keptRoute(scope: scope, shown: ScreenMemory.shared.value(memoryKey, scope: scope))
    return route.prId != nil || route.directNumber != nil
  }

  /// Fresh rows from the phone's database.
  func show(prs nextPrs: [PullRequestListItem], lanes nextLanes: [LaneSummary]? = nil) {
    if prs != nextPrs { prs = nextPrs }
    if let nextLanes, lanes != nextLanes { lanes = nextLanes }
    if !hasRead {
      hasRead = true
      remember()
    }
  }

  private func remember() {
    guard hasRead else { return }
    ScreenMemory.shared.store(
      Shown(
        prs: prs,
        lanes: lanes,
        mobileSnapshot: mobileSnapshot,
        githubSnapshot: githubSnapshot,
        externalHistoryLoaded: externalHistoryLoaded,
        historyPageLimit: historyPageLimit,
        route: route,
        place: place
      ),
      Self.memoryKey,
      scope: scope
    )
  }

  // MARK: The rows that are drawn

  /// Everything the drawn rows are made from.
  struct Source: Equatable {
    var prs: [PullRequestListItem]
    var githubSnapshot: GitHubPrSnapshot?
    var machines: [PrRemoteMachinesModel.Machine]
    var sameRepoIdentities: Set<String>
    var query: String
    var scope: PrGitHubScopeFilter
    var sort: PrGitHubSortOption
    var category: PrGitHubCategory
  }
  private var derivedFrom: Source?
  /// Filtered, sorted and counted. Not published: `derive` runs before the
  /// rows are drawn, so a list never shows one pass of the old ones.
  private(set) var derived: PrGitHubDerivedList = .empty

  /// Works the rows out again only when `source` changed.
  func derive(from source: Source, items: () -> [GitHubPrListItem]) {
    guard source != derivedFrom else { return }
    derivedFrom = source
    derived = prComputeGitHubDerivedList(
      items: items(),
      query: source.query,
      status: .all,
      scope: source.scope,
      sort: source.sort,
      category: source.category
    )
  }

  // MARK: What is open

  /// The open PR when it is read straight from GitHub. One of another
  /// repository than the tab reads now does not show; a computer that comes
  /// online leaves the page where it is.
  func directSelection(tabRepo: GitHubDirectRepoRef?) -> PrDirectSelection? {
    guard let number = route.directNumber,
      let repo = GitHubDirectRepoRef(owner: route.repoOwner, name: route.repoName),
      tabRepo == nil || tabRepo?.key == repo.key
    else { return nil }
    return PrDirectSelection(repo: repo, number: number)
  }

  func stack(tabRepo: GitHubDirectRepoRef?) -> [PrsStackPage] {
    if let prId = route.prId { return [.pr(prId)] }
    return directSelection(tabRepo: tabRepo).map { [.direct($0)] } ?? []
  }

  func open(prId: String, repo: PrDetailRouteScope?, tab: PrDetailTab) {
    if route.prId == prId {
      PrDetailPlace.opening(prId: prId, surface: .page, tab: tab, scope: scope).tab = tab
    } else {
      PrDetailPlace.startOver(prId: prId, surface: .page, tab: tab, scope: scope)
    }
    route = PrsTabRoute(prId: prId, repoOwner: repo?.repoOwner, repoName: repo?.repoName, tab: Self.saved(tab))
    selectionTaps &+= 1
  }

  func openDirect(_ repo: GitHubDirectRepoRef, number: Int, tab: PrDetailTab) {
    route = PrsTabRoute(directNumber: number, repoOwner: repo.owner, repoName: repo.name, tab: Self.saved(tab))
    selectionTaps &+= 1
  }

  /// The part of the open PR the person went to.
  func noteTab(_ tab: PrDetailTab, of prId: String) {
    guard route.prId == prId else { return }
    route.tab = Self.saved(tab)
  }

  func close() {
    route = PrsTabRoute()
  }

  private static func saved(_ tab: PrDetailTab) -> String? {
    tab == .overview ? nil : tab.rawValue
  }
}
