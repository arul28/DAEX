import OSLog
import SwiftUI

private let linearPaneLog = Logger(subsystem: "com.ade.ios", category: "linear")

/// "My issues" with nobody to ask for: Linear would send everybody's.
private struct LinearViewerUnknownError: LocalizedError {
  var errorDescription: String? { "Couldn't tell which issues are yours. Try again in a moment." }
}

/// What a group header draws in front of its title.
enum LinearGroupIcon: Hashable {
  case state(String)
  case priority(Int)
  case person(name: String?, avatarUrl: String?)
  case project(color: String?)
  case label(color: String?)
  case cycle
  case milestone
  case team
  case none
}

/// A group of issues for the list (by status, assignee, project, …), with the
/// rows to draw in display order: parents, their sub-issues nested under them,
/// and muted context rows for sub-issues the list did not load.
struct LinearIssueGroup: Identifiable {
  let id: String
  let title: String
  /// The workflow-state category for status groups; "unstarted" otherwise.
  let stateType: String
  /// Every loaded issue the group shows (parents and nested sub-issues).
  let issues: [NormalizedLinearIssue]
  var icon: LinearGroupIcon = .none
  var rows: [LinearIssueListRow] = []
  /// True for the single headerless group of "No grouping".
  var isUngrouped = false
}

/// Sub-issue progress for a parent: `done` of `total` sub-issues closed.
/// `capped` means Linear's list read stopped at its sub-issue limit, so there
/// may be more than `total`.
struct LinearSubIssueProgress: Hashable {
  let done: Int
  let total: Int
  let capped: Bool
}

/// One row of the issue list.
struct LinearIssueListRow: Identifiable {
  enum Kind {
    case issue(NormalizedLinearIssue)
    /// A sub-issue Linear lists under a loaded parent that this list did not
    /// load (filtered out or on a later page). Drawn muted, not tappable.
    case context(NormalizedLinearIssueChild)
  }

  let id: String
  let kind: Kind
  /// 0 for a top-level row, 1 for a sub-issue, 2 for its sub-issue, …
  let depth: Int
  /// For each ancestor level above the row's own (1..<depth): whether that
  /// level's vertical guide keeps going past this row.
  let guides: [Bool]
  /// Whether the row is its parent's last sub-issue (the guide ends here).
  let isLastSibling: Bool
  /// Whether sub-issue rows follow directly under this one.
  var hasChildRows = false
  let progress: LinearSubIssueProgress?
  /// A sub-issue shown without its parent above it: the parent it belongs to.
  let parentHint: NormalizedLinearIssueChild?

  var issue: NormalizedLinearIssue? {
    if case .issue(let issue) = kind { return issue }
    return nil
  }
}

struct LinearIssueFallbackSearch: Equatable {
  let query: String
  let assignedToMe: Bool
}

func linearIssueFallbackSearch(identifier: String) -> LinearIssueFallbackSearch {
  LinearIssueFallbackSearch(query: identifier, assignedToMe: false)
}

@MainActor
protocol LinearPaneSyncing: AnyObject {
  var linearConnectionStatus: LinearConnectionStatus? { get }
  /// Whose issues these are (the open project), for the pane's memory. Nil
  /// keeps none.
  var linearMemoryScope: String? { get }
  func attachedLinearIssueIds() -> Set<String>
  func fetchLinearQuickView() async throws -> LinearQuickView
  func fetchLinearIssuePickerData() async throws -> LinearIssuePickerData
  func searchLinearIssues(_ args: LinearIssueSearchArgs) async throws -> LinearIssueSearchResult
  /// Issue pages one load reads at most.
  var linearMaxPagesPerLoad: Int { get }
  /// The person's Linear display settings, or nil when nobody can read them.
  func fetchLinearViewPreferences(viewType: String, customViewId: String?) async throws -> LinearDisplayPreferences?
  /// Writes a display change to Linear, or nil when nobody can write it.
  func updateLinearViewPreferences(
    viewType: String,
    customViewId: String?,
    patch: LinearDisplayPreferencesPatch
  ) async throws -> LinearViewPreferencesUpdateResult?
}

extension LinearPaneSyncing {
  var linearMemoryScope: String? { nil }
  var linearMaxPagesPerLoad: Int { 10 }

  func fetchLinearViewPreferences(viewType: String, customViewId: String?) async throws -> LinearDisplayPreferences? {
    nil
  }

  func updateLinearViewPreferences(
    viewType: String,
    customViewId: String?,
    patch: LinearDisplayPreferencesPatch
  ) async throws -> LinearViewPreferencesUpdateResult? {
    nil
  }
}

extension SyncService: LinearPaneSyncing {
  var linearMemoryScope: String? { screenScope }
}

/// What the Linear pane last showed in one project, kept in `ScreenMemory` so
/// the pane opens on its issues and the read under it only corrects them. One
/// object, shared by the pane and the issue picker: after a sign-out drops it,
/// a store still open writes into its own copy and nothing comes back.
@MainActor
final class LinearPaneMemory {
  struct Filters: Hashable {
    var query = ""
    var assignedToMe = false
    var statePreset: LinearPaneStore.StatePreset = .all
    var projectId: String?
    var priority: Int?
  }

  struct Page {
    var issues: [NormalizedLinearIssue] = []
    var pageInfo = LinearIssueSearchResultPageInfo(hasNextPage: false, endCursor: nil)
  }

  var pickerData: LinearIssuePickerData?
  var quickView: LinearQuickView?
  var attachedIssueIds: Set<String> = []
  /// The person's display settings, per view type.
  var preferences: [String: LinearDisplayPreferences] = [:]
  /// The pane's own last filters. The picker always opens on every issue.
  var paneFilters: Filters?
  var groupCollapseOverrides: [String: Bool] = [:]
  /// The row the pane's list was left on.
  let place = ListPlace()
  private var pages: [Filters: Page] = [:]
  /// Oldest use first.
  private var pageOrder: [Filters] = []
  private var comments: [String: [LinearIssueComment]] = [:]
  private var commentsOrder: [String] = []

  static func shared(scope: String?) -> LinearPaneMemory {
    guard let scope else { return LinearPaneMemory() }
    if let kept = ScreenMemory.shared.value("linear-pane", scope: scope, as: LinearPaneMemory.self) { return kept }
    let memory = LinearPaneMemory()
    ScreenMemory.shared.store(memory, "linear-pane", scope: scope)
    return memory
  }

  func page(_ filters: Filters) -> Page? { pages[filters] }

  /// Searches are not kept: the pane never opens on one.
  func remember(_ page: Page, for filters: Filters) {
    guard filters.query.isEmpty else { return }
    pages[filters] = page
    pageOrder.removeAll { $0 == filters }
    pageOrder.append(filters)
    while pageOrder.count > 6 { pages[pageOrder.removeFirst()] = nil }
  }

  func comments(issueId: String) -> [LinearIssueComment]? { comments[issueId] }

  func remember(comments read: [LinearIssueComment], issueId: String) {
    comments[issueId] = read
    commentsOrder.removeAll { $0 == issueId }
    commentsOrder.append(issueId)
    while commentsOrder.count > 30 { comments[commentsOrder.removeFirst()] = nil }
  }

  /// Linear was disconnected, or another workspace answers now.
  func forgetWorkspace() {
    pickerData = nil
    quickView = nil
    place.topRow = nil
    preferences = [:]
    paneFilters = nil
    groupCollapseOverrides = [:]
    pages = [:]
    pageOrder = []
    comments = [:]
    commentsOrder = []
  }
}

/// The part of `issues` a filter keeps, worked out here while Linear is asked:
/// the list narrows at once instead of showing the old filter's rows, or none.
func linearIssuesMatching(
  _ filters: LinearPaneMemory.Filters,
  viewerId: String?,
  in issues: [NormalizedLinearIssue]
) -> [NormalizedLinearIssue] {
  let stateTypes = filters.statePreset.stateTypes
  return issues.filter { issue in
    if filters.assignedToMe, issue.assigneeId != viewerId || viewerId == nil { return false }
    if let stateTypes, !stateTypes.contains(issue.stateType ?? "") { return false }
    if let projectId = filters.projectId, issue.projectId != projectId { return false }
    if let priority = filters.priority, issue.priority != priority { return false }
    return true
  }
}

/// Backing store for the global Linear pane: holds the filter selection and the
/// person's Linear display settings, drives the `cto.searchLinearIssues` /
/// picker / quick-view reads, and exposes the issues grouped, ordered and
/// nested the way Linear shows them. Active-project scoped (mirrors desktop).
@MainActor
final class LinearPaneStore: ObservableObject {
  enum StatePreset: String, CaseIterable, Identifiable {
    case all, active, backlog
    var id: String { rawValue }
    var title: String {
      switch self {
      case .all: return "All"
      case .active: return "Active"
      case .backlog: return "Backlog"
      }
    }
    /// State categories sent to the host; nil = no state filter. Active is
    /// Linear's: Todo and In Progress, with Backlog on its own tab.
    var stateTypes: [String]? {
      switch self {
      case .all: return nil
      case .active: return ["unstarted", "started"]
      case .backlog: return ["backlog"]
      }
    }
  }

  static let defaultAssignedToMe = false

  enum Phase { case idle, loading, loaded, failed }

  // Filters
  @Published var query = ""
  @Published var assignedToMe = LinearPaneStore.defaultAssignedToMe
  @Published var statePreset: StatePreset = .all
  @Published var projectId: String?
  @Published var priority: Int?

  // Data
  @Published private(set) var issues: [NormalizedLinearIssue] = [] {
    didSet { rebuildGroups() }
  }
  @Published private(set) var pickerData: LinearIssuePickerData?
  @Published private(set) var quickView: LinearQuickView?
  @Published private(set) var attachedIssueIds: Set<String> = []
  @Published private(set) var phase: Phase = .idle
  @Published private(set) var loadingMore = false
  /// The first pages are being read again. Issues on screen stay meanwhile.
  @Published private(set) var reloading = false
  @Published private(set) var hasNextPage = false
  /// The last "load more" failed or brought no new issue, so the list footer
  /// waits for a tap instead of paging again on its own.
  @Published private(set) var loadMoreStalled = false
  /// Why the last load failed. With issues still on screen it is a notice over
  /// them; they stay.
  @Published private(set) var errorMessage: String?
  /// The groups the person opened or closed. Kept here, not in the list, so
  /// they survive the list moving between one column and two.
  @Published private(set) var groupCollapseOverrides: [String: Bool] = [:]

  // Display (Linear's own view preferences)
  @Published private(set) var displayPreferences: LinearDisplayPreferences = .linearDefault {
    didSet { rebuildGroups() }
  }
  /// Set when Linear did not store the last Display change ("Saved in ADE only").
  @Published private(set) var displaySaveNotice: String?
  /// Issues grouped, ordered and nested for the list. Rebuilt in one pass when
  /// the issues or the display settings change, never per row or per render.
  @Published private(set) var groupedIssues: [LinearIssueGroup] = []
  /// Groups Linear's display settings hide (`hiddenGroups`) that had issues.
  @Published private(set) var hiddenGroupCount = 0
  /// Loaded issues the list hides because completed issues are turned off.
  @Published private(set) var hiddenCompletedCount = 0

  private let pageSize = 100
  private let maxPagesPerRequest = 10
  /// Pages one reload of a longer list reads at most: the 2,000 issues the list
  /// pages to on its own, and inside the account's 30 requests a minute.
  private let maxPagesPerReload = 20
  private var endCursor: String?
  private var searchGeneration = 0
  private var reloadTask: Task<Void, Never>?
  private let sync: any LinearPaneSyncing
  /// The view type whose display settings `displayPreferences` holds.
  private var preferencesViewType: String?
  /// Display settings changed on this phone this session, per view type, so a
  /// change Linear refused survives switching tabs and back.
  private var sessionPreferences: [String: LinearDisplayPreferences] = [:]
  private var preferencesWriteGeneration = 0
  private let memory: LinearPaneMemory
  private let memoryScope: String?
  private let remembersFilters: Bool
  /// The row the list was left on: the pane's own is kept for its next open.
  let place: ListPlace
  /// The filters whose issues `issues` holds. Nil while it holds none.
  private var shownFilters: LinearPaneMemory.Filters?

  /// `remembersFilters`: the pane opens on the filters it was closed with.
  init(sync: any LinearPaneSyncing, remembersFilters: Bool = false) {
    self.sync = sync
    self.remembersFilters = remembersFilters
    memoryScope = sync.linearMemoryScope
    memory = LinearPaneMemory.shared(scope: memoryScope)
    place = remembersFilters ? memory.place : ListPlace()
    pickerData = memory.pickerData
    quickView = memory.quickView
    attachedIssueIds = memory.attachedIssueIds
    groupCollapseOverrides = memory.groupCollapseOverrides
    if remembersFilters, let filters = memory.paneFilters {
      assignedToMe = filters.assignedToMe
      statePreset = filters.statePreset
      projectId = filters.projectId
      priority = filters.priority
    }
    showRememberedIssues()
  }

  private var filters: LinearPaneMemory.Filters {
    LinearPaneMemory.Filters(
      query: query.trimmingCharacters(in: .whitespacesAndNewlines),
      assignedToMe: assignedToMe,
      statePreset: statePreset,
      projectId: projectId,
      priority: priority
    )
  }

  /// False after the phone moved to another project under an open store: its
  /// answers belong to that one.
  private var ownsAnswers: Bool { sync.linearMemoryScope == memoryScope }

  /// Puts the current filters' last known issues on screen: the ones this
  /// filter showed before, or the matching part of the whole list. A search
  /// keeps the rows it started from until Linear answers it.
  private func showRememberedIssues() {
    let wanted = filters
    guard wanted != shownFilters, wanted.query.isEmpty else { return }
    // Another filter's list starts at its top.
    if shownFilters != nil { place.topRow = nil }
    if let known = sessionPreferences[viewType] ?? memory.preferences[viewType], known != displayPreferences {
      displayPreferences = known
    }
    if let page = memory.page(wanted) {
      show(page, for: wanted)
      phase = .loaded
    } else if let all = memory.page(LinearPaneMemory.Filters()) {
      let rows = linearIssuesMatching(wanted, viewerId: viewerId, in: all.issues)
      show(LinearPaneMemory.Page(issues: rows), for: wanted)
      phase = .loading
    } else if shownFilters != nil {
      show(LinearPaneMemory.Page(), for: nil)
      phase = .loading
    }
  }

  private func show(_ page: LinearPaneMemory.Page, for filters: LinearPaneMemory.Filters?) {
    if issues != page.issues { issues = page.issues }
    endCursor = page.pageInfo.endCursor
    hasNextPage = page.pageInfo.hasNextPage
    shownFilters = filters
  }

  func setGroup(_ id: String, collapsed: Bool) {
    groupCollapseOverrides[id] = collapsed
    memory.groupCollapseOverrides = groupCollapseOverrides
  }

  var viewerId: String? {
    [quickView?.viewer?.id, quickView?.connection.viewerId].compactMap { $0 }.first { !$0.isEmpty }
  }

  var workspaceTitle: String {
    quickView?.organization?.name
      ?? sync.linearConnectionStatus?.organizationName
      ?? "Linear"
  }

  var viewerLabel: String? {
    quickView?.viewer?.displayName ?? quickView?.connection.viewerName
  }

  var projects: [LinearCatalogProject] { pickerData?.projects ?? [] }

  func projectName(for id: String?) -> String? {
    guard let id else { return nil }
    return projects.first { $0.id == id }?.name
  }

  /// Linear's view type for the current tab: "My issues" when only the
  /// person's issues show, else the state tab.
  var viewType: String {
    if assignedToMe { return "myIssues" }
    switch statePreset {
    case .all: return "allIssues"
    case .active: return "activeIssues"
    case .backlog: return "backlog"
    }
  }

  /// True when no search or filter narrows the list.
  var hasNoFilters: Bool {
    query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !assignedToMe && statePreset == .all && projectId == nil && priority == nil
  }

  // MARK: Loads

  /// First load when the pane opens: the attached-issue set, then the catalog,
  /// the quick view and every page matching the current filters, side by side.
  func start() async {
    await load(comparingWith: quickView)
  }

  /// After a connect or a disconnect: nothing the old connection brought stays.
  func restartAfterConnectionChange() async {
    forgetWorkspace()
    await load(comparingWith: nil)
  }

  private func load(comparingWith known: LinearQuickView?) async {
    refreshAttachedIssueIds()
    // "My issues" need the quick view first, and read it themselves (`reload`).
    let viewerFirst = assignedToMe && viewerId == nil
    await withTaskGroup(of: Void.self) { group in
      group.addTask { await self.loadCatalog() }
      if !viewerFirst { group.addTask { _ = await self.loadQuickView(comparingWith: known) } }
      group.addTask { await self.reload() }
    }
  }

  private func forgetWorkspace() {
    memory.forgetWorkspace()
    pickerData = nil
    // It names the person "My issues" are asked for.
    quickView = nil
    if projectId != nil { projectId = nil }
    sessionPreferences = [:]
    preferencesViewType = nil
    groupCollapseOverrides = [:]
    show(LinearPaneMemory.Page(), for: nil)
    phase = .loading
  }

  func refreshAttachedIssueIds() {
    let ids = sync.attachedLinearIssueIds()
    if ids != attachedIssueIds { attachedIssueIds = ids }
    memory.attachedIssueIds = ids
  }

  /// Resolves a single issue by its identifier (e.g. `ENG-123`) for the deep-link
  /// jump-to-issue flow. Prefers an exact identifier match over the first result.
  func fetchIssue(identifier: String) async -> NormalizedLinearIssue? {
    var args = LinearIssueSearchArgs()
    args.query = identifier
    args.first = 10
    guard let result = try? await sync.searchLinearIssues(args) else { return nil }
    return result.issues.first { $0.identifier.caseInsensitiveCompare(identifier) == .orderedSame }
      ?? result.issues.first
  }

  // A failed read keeps the last answer: it says nothing about the catalog or
  // the connection.
  private func loadCatalog() async {
    guard let read = try? await sync.fetchLinearIssuePickerData() else { return }
    if read != pickerData { pickerData = read }
    if ownsAnswers { memory.pickerData = read }
  }

  /// `known`: the connection the issues on screen came from. When another one
  /// answers now, they go and everything loads again. Returns why a read failed.
  private func loadQuickView(comparingWith known: LinearQuickView?) async -> Error? {
    let read: LinearQuickView
    do { read = try await sync.fetchLinearQuickView() } catch { return error }
    let changed = known.map { Self.isAnotherWorkspace($0, read) } ?? false
    if changed { forgetWorkspace() }
    quickView = read
    if ownsAnswers { memory.quickView = read }
    guard changed else { return nil }
    await loadCatalog()
    await reload()
    return nil
  }

  private static func isAnotherWorkspace(_ before: LinearQuickView, _ now: LinearQuickView) -> Bool {
    if before.connection.connected != now.connection.connected { return true }
    let organizations = (before.organization?.id ?? before.connection.organizationId, now.organization?.id ?? now.connection.organizationId)
    if let old = organizations.0, let new = organizations.1, old != new { return true }
    let viewers = (before.viewer?.id ?? before.connection.viewerId, now.viewer?.id ?? now.connection.viewerId)
    if let old = viewers.0, let new = viewers.1, old != new { return true }
    return false
  }

  /// Debounced reload for live filter/search changes. What the phone already
  /// knows about the new filter shows now.
  func scheduleReload() {
    showRememberedIssues()
    reloadTask?.cancel()
    reloadTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 250_000_000)
      if Task.isCancelled { return }
      await self?.reload()
    }
  }

  func reload() async {
    searchGeneration += 1
    let generation = searchGeneration
    reloading = true
    defer { if generation == searchGeneration { reloading = false } }
    loadMoreStalled = false
    showRememberedIssues()
    let asked = filters
    if remembersFilters {
      memory.paneFilters = asked
      memory.paneFilters?.query = ""
    }
    // An answer already on screen, even an empty one, stays there meanwhile.
    let showsAnswer = shownFilters == asked && memory.page(asked) != nil
    if !showsAnswer {
      phase = .loading
      errorMessage = nil
    }
    // "My issues" are asked for by the person's id, which the quick view brings.
    var viewerFailure: Error?
    if asked.assignedToMe, viewerId == nil {
      viewerFailure = await loadQuickView(comparingWith: quickView)
      guard generation == searchGeneration else { return }
    }
    // Settings not read yet come first: their order decides which issues the
    // first pages bring.
    await loadDisplayPreferencesIfNeeded()
    guard generation == searchGeneration else { return }
    do {
      try Task.checkCancellation()
      if asked.assignedToMe, viewerId == nil { throw viewerFailure ?? LinearViewerUnknownError() }
      // A list the person paged further is read as far as it goes: a shorter
      // answer would take away the row they are on.
      let result = try await loadAllPages(after: nil, atLeast: showsAnswer ? issues.count : 0)
      guard generation == searchGeneration else { return }
      let page = LinearPaneMemory.Page(issues: result.issues, pageInfo: result.pageInfo)
      show(page, for: asked)
      if ownsAnswers { memory.remember(page, for: asked) }
      errorMessage = nil
      phase = .loaded
    } catch is CancellationError {
      return
    } catch {
      guard generation == searchGeneration else { return }
      errorMessage = SyncUserFacingError.message(for: error)
      if showsAnswer || (shownFilters == asked && !issues.isEmpty) {
        phase = .loaded
      } else {
        show(LinearPaneMemory.Page(), for: nil)
        phase = .failed
      }
    }
  }

  func loadMore() async {
    // A page asked for while the first ones load again would mix two reads.
    guard hasNextPage, !loadingMore, !reloading, let cursor = endCursor else { return }
    loadingMore = true
    let generation = searchGeneration
    do {
      let result = try await loadAllPages(after: cursor)
      if generation == searchGeneration {
        let countBefore = issues.count
        issues = linearMergeIssuePages(issues, result.issues)
        endCursor = result.pageInfo.endCursor
        hasNextPage = result.pageInfo.hasNextPage
        loadMoreStalled = issues.count <= countBefore
        if let shownFilters, ownsAnswers {
          memory.remember(LinearPaneMemory.Page(issues: issues, pageInfo: result.pageInfo), for: shownFilters)
        }
      }
    } catch is CancellationError {
      // A newer reload superseded this paging request.
    } catch {
      // Keep what we have; the footer shows a "Load more" button to retry.
      if generation == searchGeneration { loadMoreStalled = true }
      linearPaneLog.notice("linear load_more failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
    loadingMore = false
  }

  func showFallbackSearch(identifier: String) {
    let fallback = linearIssueFallbackSearch(identifier: identifier)
    query = fallback.query
    assignedToMe = fallback.assignedToMe
    statePreset = .all
    projectId = nil
    priority = nil
    scheduleReload()
  }

  private func currentArgs(after: String?) -> LinearIssueSearchArgs {
    var args = LinearIssueSearchArgs()
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { args.query = trimmed }
    if assignedToMe, let viewerId { args.assigneeId = viewerId }
    args.stateTypes = linearStateTypesToRequest(statePreset.stateTypes, showCompletedIssues: displayPreferences.showCompletedIssues)
    args.projectId = projectId
    args.priority = priority
    args.first = pageSize
    args.after = after
    // Manual is sent too, so the first pages bring Linear's own order. An
    // older brain ignores these.
    args.ordering = displayPreferences.ordering.rawValue
    args.orderingDirection = displayPreferences.orderingDirection
    return args
  }

  /// `atLeast`: reads on past the usual pages of one load to this many issues.
  private func loadAllPages(after initialCursor: String?, atLeast: Int = 0) async throws -> LinearIssueSearchResult {
    var loaded: [NormalizedLinearIssue] = []
    var cursor = initialCursor
    var pageInfo = LinearIssueSearchResultPageInfo(hasNextPage: true, endCursor: cursor)
    var seenCursors = Set<String>()
    var pagesLoaded = 0

    let usualPages = min(maxPagesPerRequest, sync.linearMaxPagesPerLoad)
    while pageInfo.hasNextPage,
          pagesLoaded < usualPages || (loaded.count < atLeast && pagesLoaded < maxPagesPerReload) {
      try Task.checkCancellation()
      if let cursor {
        guard seenCursors.insert(cursor).inserted else {
          pageInfo = LinearIssueSearchResultPageInfo(hasNextPage: false, endCursor: cursor)
          break
        }
      }
      let result = try await sync.searchLinearIssues(currentArgs(after: cursor))
      pagesLoaded += 1
      loaded = linearMergeIssuePages(loaded, result.issues)
      pageInfo = result.pageInfo
      guard pageInfo.hasNextPage else {
        break
      }
      guard let nextCursor = pageInfo.endCursor else {
        pageInfo = LinearIssueSearchResultPageInfo(hasNextPage: false, endCursor: nil)
        break
      }
      cursor = nextCursor
    }

    return LinearIssueSearchResult(issues: loaded, pageInfo: pageInfo)
  }

  // MARK: Display settings

  /// Reads Linear's display settings when the tab's view type changed since
  /// the last read. A change made on this phone this session wins; with no
  /// answer (older brain, the account path, an error) the last ones read hold,
  /// or Linear's defaults.
  private func loadDisplayPreferencesIfNeeded() async {
    let type = viewType
    guard preferencesViewType != type else { return }
    preferencesViewType = type
    if let session = sessionPreferences[type] {
      if session != displayPreferences { displayPreferences = session }
      return
    }
    guard let known = memory.preferences[type] else {
      await readDisplayPreferences(type, orElse: .linearDefault)
      return
    }
    if known != displayPreferences { displayPreferences = known }
    // The issues need not wait for settings that rarely change: they load
    // again only when Linear's new ones would bring other issues.
    Task {
      await readDisplayPreferences(type, orElse: known)
      guard preferencesViewType == type, displayPreferences.ordering != known.ordering
        || displayPreferences.orderingDirection != known.orderingDirection
        || displayPreferences.showCompletedIssues != known.showCompletedIssues
      else { return }
      await reload()
    }
  }

  private func readDisplayPreferences(_ type: String, orElse fallback: LinearDisplayPreferences) async {
    let fetched: LinearDisplayPreferences?
    do {
      fetched = try await sync.fetchLinearViewPreferences(viewType: type, customViewId: nil)
    } catch {
      linearPaneLog.notice("linear display_read failed; keeping known or defaults error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      fetched = nil
    }
    // A newer tab switch already moved on; its own read decides.
    guard preferencesViewType == type, sessionPreferences[type] == nil else { return }
    let next = fetched ?? fallback
    if next != displayPreferences { displayPreferences = next }
    if let fetched, ownsAnswers { memory.preferences[type] = fetched }
    displaySaveNotice = nil
  }

  /// Applies a Display menu change now, then writes it to Linear. When Linear
  /// does not store it, the change stays for this session with a quiet notice.
  func updateDisplay(_ patch: LinearDisplayPreferencesPatch) {
    let type = viewType
    let previousOrdering = displayPreferences.ordering
    let previousDirection = displayPreferences.orderingDirection
    let previousShowCompleted = displayPreferences.showCompletedIssues
    var next = displayPreferences
    if let grouping = patch.grouping { next.grouping = grouping }
    if let ordering = patch.ordering { next.ordering = ordering }
    if let direction = patch.orderingDirection { next.orderingDirection = direction }
    if let nesting = patch.nesting { next.nesting = nesting }
    if let showCompleted = patch.showCompletedIssues { next.showCompletedIssues = showCompleted }
    if let hiddenGroups = patch.hiddenGroups { next.hiddenGroups = hiddenGroups }
    guard next != displayPreferences else { return }
    preferencesViewType = type
    sessionPreferences[type] = next
    displayPreferences = next
    // Closed issues are left out on the server, so turning them on or off
    // reloads. Otherwise only a partial list needs the server's new order; a
    // complete one re-sorts in place.
    if next.showCompletedIssues != previousShowCompleted {
      scheduleReload()
    } else if hasNextPage, next.ordering != previousOrdering || next.orderingDirection != previousDirection {
      scheduleReload()
    }

    preferencesWriteGeneration += 1
    let generation = preferencesWriteGeneration
    Task { [weak self] in
      guard let self else { return }
      let result: LinearViewPreferencesUpdateResult?
      do {
        result = try await self.sync.updateLinearViewPreferences(viewType: type, customViewId: nil, patch: patch)
      } catch {
        linearPaneLog.notice("linear display_write failed; kept for this session error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        result = nil
      }
      // A later change owns the notice.
      guard generation == self.preferencesWriteGeneration else { return }
      if let result, result.savedToLinear {
        self.displaySaveNotice = nil
        // Linear's stored copy, unless the tab moved on meanwhile.
        if self.viewType == type {
          self.sessionPreferences[type] = nil
          self.displayPreferences = result.preferences
        }
        if self.ownsAnswers { self.memory.preferences[type] = result.preferences }
      } else {
        self.displaySaveNotice = "Saved in \(Brand.name) only"
      }
    }
  }

  /// Shows every group the display settings hide (writes `hiddenGroups: []`).
  func showAllGroups() {
    updateDisplay(LinearDisplayPreferencesPatch(hiddenGroups: []))
  }

  private func rebuildGroups() {
    let built = linearBuildIssueGroups(issues, preferences: displayPreferences)
    groupedIssues = built.groups
    hiddenGroupCount = built.hiddenGroupCount
    hiddenCompletedCount = built.hiddenCompletedCount
  }
}
