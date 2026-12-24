import Combine
import OSLog
import SwiftUI
import UIKit

// A GitHub pull request or issue link, opened in the app.
//
// The page shows in a sheet above whatever is on screen, so the reader keeps
// their place in the thread. It loads by its GitHub address: it does not need a
// row in this phone's lists. When nothing here can read it (no computer, no
// GitHub sign-in), the tap opens GitHub.

private let gitHubLinkLog = Logger(subsystem: "com.ade.ios", category: "GitHubLink")

struct WorkGitHubLink: Equatable {
  enum Kind { case pullRequest, issue }

  let kind: Kind
  let owner: String
  let name: String
  let number: Int
  let url: URL
  /// The tab the caller asked for, when the address does not name it.
  var askedTab: PrDetailTab?

  init?(_ url: URL) {
    let address = url.absoluteString
    if let pull = prGitHubCoordinates(fromUrl: address) {
      (kind, owner, name, number) = (.pullRequest, pull.repoOwner, pull.repoName, pull.githubPrNumber)
    } else if let issue = gitHubIssueCoordinates(fromUrl: address) {
      (kind, owner, name, number) = (.issue, issue.repoOwner, issue.repoName, issue.number)
    } else {
      return nil
    }
    self.url = url
  }

  var label: String { "\(owner)/\(name) #\(number)" }

  /// `/pull/12/files` and `/pull/12/checks` name a tab.
  var pullRequestTab: PrDetailTab {
    if let askedTab { return askedTab }
    switch url.pathComponents.dropFirst(5).first {
    case "files", "changes": return .files
    case "checks": return .checks
    default: return .overview
    }
  }
}

/// What reads a link's page on this phone.
private enum WorkGitHubLinkReader {
  /// The connected computer: the full pull request page, or the issue page.
  case computer
  /// This phone's own GitHub sign-in: the pull request page, to read.
  case account(GitHubDirectRepoRef)
}

@MainActor
private func workGitHubLinkReader(_ link: WorkGitHubLink, sync: SyncService) async -> WorkGitHubLinkReader? {
  let action = link.kind == .pullRequest ? "prs.getMobileGithubDetail" : "github.getIssue"
  if sync.canAskForLiveRequests(), sync.projectHostIsLive, sync.activeProjectId != nil,
     sync.supportsRemoteAction(action) {
    return .computer
  }
  guard link.kind == .pullRequest, AccountService.shared.isSignedIn,
        let repo = GitHubDirectRepoRef(owner: link.owner, name: link.name) else { return nil }
  let github = GitHubAccountConnection.shared
  if github.state == .unknown { await github.refreshStatus() }
  return github.state.isConnected ? .account(repo) : nil
}

/// The link that opens now. A second tap on it does nothing. A tap on another
/// link takes its place, and a move to another place in the app ends it.
@MainActor private var workGitHubLinkOpening: (id: UUID, url: URL)?

/// Opens a GitHub pull request or issue in the app. False for every other
/// address: the caller opens it its usual way. `tab` is the pull request tab
/// to show when the address does not name one.
@MainActor
func workOpenGitHubLink(_ url: URL, tab: PrDetailTab? = nil) -> Bool {
  guard var link = WorkGitHubLink(url), let sync = SyncService.shared else { return false }
  link.askedTab = tab
  guard workGitHubLinkOpening?.url != url else { return true }
  let id = UUID()
  workGitHubLinkOpening = (id, url)
  let isWanted: @MainActor () -> Bool = { workGitHubLinkOpening?.id == id }
  let openChats = sync.visibleChatSessionIds
  let departure = workNavigationRequests(sync, openChats: openChats).first().sink {
    if isWanted() { workGitHubLinkOpening = nil }
  }
  Task { @MainActor [link] in
    defer {
      departure.cancel()
      if isWanted() { workGitHubLinkOpening = nil }
    }
    if let reader = await workGitHubLinkReader(link, sync: sync),
       await WorkGitHubLinkController.present(
         link, reader: reader, sync: sync, openChats: openChats, isWanted: isWanted
       ) { return }
    if isWanted() { _ = await UIApplication.shared.open(url) }
  }
  return true
}

/// Opens a web link for a caller with no `openURL` of its own (a menu, a UIKit
/// view): a GitHub pull request or issue in the app, every other page in the browser.
@MainActor
func workOpenWebLink(_ url: URL) {
  if !workOpenGitHubLink(url) { UIApplication.shared.open(url) }
}

/// The sheet's own controller, presented above the front-most one: a link can
/// be in a chat, in a sheet over a chat, or in a UIKit terminal.
private final class WorkGitHubLinkController: UIHostingController<AnyView> {
  private var departures: AnyCancellable?

  /// False when no controller could take the sheet, or the tap is not wanted any more.
  static func present(
    _ link: WorkGitHubLink,
    reader: WorkGitHubLinkReader,
    sync: SyncService,
    openChats: Set<String>,
    isWanted: @MainActor () -> Bool
  ) async -> Bool {
    // A long-press menu still closes when its action runs, and would take a
    // sheet on it along. Wait for it, for one second at most.
    for _ in 0..<20 {
      guard isWanted() else { return false }
      if let front = frontMost() {
        if link.kind == .pullRequest { workPullRequestStartsOver(link, sync: sync) }
        let sheet = WorkGitHubLinkController(rootView: AnyView(
          WorkGitHubLinkSheet(link: link, reader: reader)
            .environmentObject(sync)
            .tint(ADEColor.accent)
        ))
        // The app's own light or dark choice is on the presenter, not the window.
        sheet.overrideUserInterfaceStyle = front.traitCollection.userInterfaceStyle
        sheet.departures = workNavigationRequests(sync, openChats: openChats).sink { [weak sheet] in
          sheet?.presentingViewController?.dismiss(animated: true)
        }
        front.present(sheet, animated: true)
        return true
      }
      try? await Task.sleep(for: .milliseconds(50))
    }
    return false
  }

  /// Nil while a controller appears, goes away, or is a menu.
  private static func frontMost() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    guard var front = scene?.keyWindow?.rootViewController else { return nil }
    while let next = front.presentedViewController { front = next }
    let isMenu = String(describing: type(of: front)).contains("ContextMenu")
    return isMenu || front.isBeingPresented || front.isBeingDismissed ? nil : front
  }
}

/// Fires when something moves the app to another place ("Open lane" in the
/// sheet, a notification tap): a sheet above it then goes, so that place shows.
///
/// `openChats`: chats already on screen. A request for one of them moves
/// nothing. An outside link to a resting computer's chat asks again after 5
/// seconds, when the person can already read that chat and tap a link in it.
@MainActor
func workNavigationRequests(_ sync: SyncService, openChats: Set<String> = []) -> AnyPublisher<Void, Never> {
  func asked<Request>(
    _ request: Published<Request?>.Publisher,
    where moves: @escaping (Request) -> Bool = { _ in true }
  ) -> AnyPublisher<Void, Never> {
    request.dropFirst().compactMap { $0 }.filter(moves).map { _ in () }.eraseToAnyPublisher()
  }
  return Publishers.MergeMany([
    asked(sync.$requestedLaneNavigation),
    asked(sync.$requestedWorkLaneNavigation),
    asked(sync.$requestedWorkSessionNavigation, where: { !openChats.contains($0.sessionId) }),
    asked(sync.$requestedFilesNavigation),
    asked(sync.$requestedPrNavigation),
    asked(sync.$requestedLinearIssueNavigation),
  ]).eraseToAnyPublisher()
}

/// The page opens on the tab the link names, not where it was last left.
@MainActor
private func workPullRequestStartsOver(_ link: WorkGitHubLink, sync: SyncService) {
  PrDetailPlace.startOver(
    prId: prSyntheticGitHubId(repoOwner: link.owner, repoName: link.name, githubPrNumber: link.number),
    surface: .link,
    tab: link.pullRequestTab,
    scope: sync.screenScope
  )
}

private struct WorkGitHubLinkSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  let link: WorkGitHubLink
  let reader: WorkGitHubLinkReader
  /// GitHub gives a pull request's address under `/issues/` too.
  @State private var issueIsPullRequest = false
  @State private var lanes: [LaneSummary] = []

  var body: some View {
    NavigationStack {
      page
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Done") { dismiss() }
          }
        }
    }
  }

  @ViewBuilder
  private var page: some View {
    switch reader {
    case .account(let repo):
      PrDirectDetailScreen(repo: repo, number: link.number, initialPull: nil, computerName: nil, initialTab: link.pullRequestTab)
        .toolbar { WorkOpenOnGitHubItem(url: link.url) }
    case .computer where link.kind == .pullRequest || issueIsPullRequest:
      PrDetailView(
        prId: prSyntheticGitHubId(repoOwner: link.owner, repoName: link.name, githubPrNumber: link.number),
        transitionNamespace: nil,
        requestedRepoOwner: link.owner,
        requestedRepoName: link.name,
        availableLanes: lanes,
        initialTab: link.pullRequestTab,
        surface: .link
      )
      .task { lanes = (try? await syncPublishes.service.fetchLanes()) ?? [] }
    case .computer:
      WorkGitHubIssueLinkScreen(link: link, sync: syncPublishes.service) {
        workPullRequestStartsOver(link, sync: syncPublishes.service)
        issueIsPullRequest = true
      }
    }
  }
}

/// One issue, read by its address and then shown as the Issues pane shows it.
private struct WorkGitHubIssueLinkScreen: View {
  let link: WorkGitHubLink
  let sync: SyncService
  let onPullRequest: () -> Void
  private let repo: GitHubRepoRefDTO
  @StateObject private var store: GitHubIssuesPaneStore
  @State private var issue: GitHubIssueRow?
  @State private var failure: String?

  init(link: WorkGitHubLink, sync: SyncService, onPullRequest: @escaping () -> Void) {
    self.link = link
    self.sync = sync
    self.onPullRequest = onPullRequest
    let repo = GitHubRepoRefDTO(owner: link.owner, name: link.name)
    self.repo = repo
    _store = StateObject(wrappedValue: GitHubIssuesPaneStore(sync: sync, repo: repo))
  }

  var body: some View {
    if let issue {
      GitHubIssueDetailScreen(repo: repo, initial: issue, store: store, initialIsFresh: true)
    } else {
      Group {
        if let failure {
          ADEEmptyStateView(
            symbol: "exclamationmark.triangle",
            title: "Couldn’t load \(link.label)",
            message: failure,
            centered: true
          ) {
            Button("Try again") { self.failure = nil }
              .buttonStyle(ADEKitButtonStyle(tone: .accent))
            Link("Open on GitHub", destination: link.url)
              .buttonStyle(ADEKitButtonStyle())
          }
        } else {
          ProgressView()
            .task { await load() }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .adeAtmosphericBackground(.sheet)
      .navigationTitle(Text(verbatim: "#\(link.number)"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { WorkOpenOnGitHubItem(url: link.url) }
    }
  }

  private func load() async {
    do {
      let row = try await sync.fetchGitHubIssue(repo, number: link.number)
      if row.isPullRequest { onPullRequest() } else { issue = row }
    } catch {
      guard !Task.isCancelled else { return }
      gitHubLinkLog.warning("GitHub issue read failed: \(error.localizedDescription, privacy: .public)")
      failure = SyncUserFacingError.message(for: error)
    }
  }
}

private struct WorkOpenOnGitHubItem: ToolbarContent {
  let url: URL

  var body: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      Link(destination: url) { Label("Open on GitHub", systemImage: "arrow.up.right.square") }
    }
  }
}
