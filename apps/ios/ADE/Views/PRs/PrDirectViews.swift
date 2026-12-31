import SwiftUI
import UIKit

// Pull requests read straight from GitHub with the ADE account's GitHub
// sign-in, for a project with no computer online (spec 3.10). The machine
// path (lane links, chat cards, actions) stays the PRs tab's own; this path
// reads and links out to GitHub.
//
// Request budget (the desktop's `accountGithubPullsStore.ts`):
// - One list read when the screen appears, then one every 60 s, only while
//   the screen is on screen and the app is in front. No timer otherwise.
// - Every read is ETag'd, so an unchanged list is a free `304`.
// - The timed read is a background read: it stops while the rate limit is
//   below 10 %.
// - A state only a person can fix (not connected, App not installed, ...)
//   waits 5 minutes between timed reads; a rate limit or an outage waits
//   until the time GitHub gives.
// - Detail, checks, reviews and comments are read once when a PR opens, and
//   again only on pull to refresh.

// MARK: - State copy

enum GitHubDirectStateAction: Equatable {
  case connect(String)
  case link(String, URL)
  /// Connect GitHub in install mode: an existing installation opens straight
  /// on its repo picker, for a repository DAEX can't reach yet.
  case install(String)

  var isConnect: Bool {
    if case .connect = self { return true }
    return false
  }
}

struct GitHubDirectStateCopy: Equatable {
  let title: String
  let body: String
  var primary: GitHubDirectStateAction?
  var secondary: GitHubDirectStateAction?
}

let adeGitHubAppInstallURL = URL(string: githubAppInstallURLString)!
private let githubInstallationsURL = URL(string: "https://github.com/settings/installations")!

/// The words for each state a direct read can end in (spec section 5, the
/// phone's lines from spec 3.9). Nil for kinds that need no notice. Pure.
func githubDirectStateCopy(
  _ error: GitHubDirectError,
  owner: String? = nil,
  name: String? = nil,
  githubLogin: String? = nil,
  formatTime: (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
) -> GitHubDirectStateCopy? {
  let owner = error.owner ?? owner
  let name = error.name ?? name
  let repo = owner.flatMap { owner in name.map { "\(owner)/\($0)" } } ?? "this repository"
  let ownerLabel = owner ?? "the repository's owner"
  func installation(_ url: String?) -> URL {
    guard let url, let parsed = URL(string: url), parsed.scheme == "https", parsed.host == "github.com" else {
      return githubInstallationsURL
    }
    return parsed
  }
  switch error.kind {
  case .notConnected:
    if error.reason == "signed_out" {
      return GitHubDirectStateCopy(title: "Sign in to \(Brand.name)", body: "Sign in to your \(Brand.name) account to see pull requests here.")
    }
    if error.reason == "unsupported" {
      return GitHubDirectStateCopy(title: "GitHub", body: "Your \(Brand.name) account can't connect GitHub yet. Pull requests show when a computer with this project is online.")
    }
    return GitHubDirectStateCopy(
      title: "Connect GitHub",
      body: "Connect GitHub to see pull requests from this phone.",
      primary: .connect("Connect GitHub")
    )
  case .signInExpired:
    return GitHubDirectStateCopy(
      title: "GitHub connection ended",
      body: "Connect GitHub again to keep working with pull requests.",
      primary: .connect("Connect GitHub")
    )
  case .appNotInstalled:
    if error.reason == "read_only" {
      return GitHubDirectStateCopy(
        title: "Read only",
        body: "You can read \(repo), but \(Brand.name) can't change it until the \(Brand.name) GitHub App is installed on \(ownerLabel).",
        primary: .link("Install on GitHub", adeGitHubAppInstallURL)
      )
    }
    return GitHubDirectStateCopy(
      title: "Install the \(Brand.name) GitHub App",
      body: "\(Brand.name) can't read \(repo) yet. Install the \(Brand.name) GitHub App on \(ownerLabel).",
      primary: .link("Install on GitHub", adeGitHubAppInstallURL)
    )
  case .rightsNotAccepted:
    let orgLine = error.accountType == "Organization"
      ? " If you don't own \(ownerLabel), ask an owner of \(ownerLabel) to approve the update."
      : ""
    return GitHubDirectStateCopy(
      title: "Approve the \(Brand.name) GitHub App's update",
      body: "The \(Brand.name) GitHub App on \(ownerLabel) still has its old permissions. Approve the update so \(Brand.name) can push and open pull requests. Until then, you can read pull requests here but not change them.\(orgLine)",
      primary: .link("Review on GitHub", installation(error.manageUrl))
    )
  case .repoNotReachable:
    if error.sso {
      var copy = GitHubDirectStateCopy(
        title: "Single sign-on needed",
        body: "Start a single sign-on session for \(ownerLabel) on GitHub, then connect GitHub again.",
        secondary: .connect("Connect again")
      )
      if let owner, let url = URL(string: "https://github.com/orgs/\(owner)/sso") {
        copy.primary = .link("Start single sign-on", url)
      }
      return copy
    }
    let who = githubLogin.map { ", or check that @\($0) has access to it" } ?? ", or check that your GitHub account has access to it"
    if error.reason == "installation_suspended" {
      return GitHubDirectStateCopy(
        title: "Repository not reachable",
        body: "The \(Brand.name) GitHub App on \(ownerLabel) is suspended. Turn it back on to reach \(repo).",
        primary: .link("Open on GitHub", installation(error.manageUrl))
      )
    }
    return GitHubDirectStateCopy(
      title: "Select the repo on GitHub",
      body: "\(Brand.name) doesn't have access to \(repo) yet. Select it in the \(Brand.name) GitHub App's repositories\(who).",
      // The installation's own page when GitHub named it; else the install flow finds it.
      primary: error.manageUrl == nil ? .install("Select repo on GitHub") : .link("Select repo on GitHub", installation(error.manageUrl))
    )
  case .rateLimited:
    return GitHubDirectStateCopy(
      title: "GitHub rate limit reached",
      body: error.retryAt.map { "GitHub rate limit reached. Pull requests update again at \(formatTime($0))." }
        ?? "GitHub rate limit reached. Pull requests update again in a few minutes."
    )
  case .githubUnavailable:
    return GitHubDirectStateCopy(
      title: "GitHub isn't answering",
      body: error.retryAt.map { "GitHub isn't answering right now. \(Brand.name) tries again at \(formatTime($0))." }
        ?? "GitHub isn't answering right now. \(Brand.name) tries again soon."
    )
  case .forbidden:
    return GitHubDirectStateCopy(title: "GitHub refused", body: "GitHub didn't let \(Brand.name) read \(repo).")
  case .notFound, .invalidRequest:
    return nil
  }
}

/// The kinds a person fixes on GitHub or in ADE.
func githubDirectIsPersonState(_ kind: GitHubDirectErrorKind) -> Bool {
  switch kind {
  case .notConnected, .signInExpired, .appNotInstalled, .rightsNotAccepted, .repoNotReachable: return true
  default: return false
  }
}

// MARK: - State card

/// An existing installation can leave the web sheet on GitHub's settings page.
struct GitHubSignInInsteadButton: View {
  @ObservedObject private var connection = GitHubAccountConnection.shared
  var forCloudLaunch = false
  var onConnected: @MainActor () async -> Void = {}

  var body: some View {
    if connection.offersSignInInstead && !connection.connecting {
      VStack(alignment: .leading, spacing: 6) {
        Text("Already installed \(Brand.name) on GitHub? Sign in directly instead.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Button {
          Task { @MainActor in
            await connection.connect(forCloudLaunch: forCloudLaunch, mode: .authorize)
            if connection.state.isConnected { await onConnected() }
          }
        } label: {
          Label("Sign in directly with GitHub", systemImage: "arrow.right.circle")
        }
        .buttonStyle(ADEKitButtonStyle(prominent: false))
        .overlay(
          Capsule(style: .continuous)
            .strokeBorder(ADEKit.edge, lineWidth: 0.75)
            .allowsHitTesting(false)
        )
        .accessibilityIdentifier("GitHub.SignInDirectly")
      }
      .padding(.vertical, 4)
    }
  }
}

/// Inline Connect GitHub recovery controls shown alongside Retry whenever a
/// live PR, Issue, or Git action fails with a GitHub authentication error.
struct GitHubAuthRecoveryControls: View {
  @ObservedObject private var connection = GitHubAccountConnection.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  var forCloudLaunch: Bool = false
  var showHostCliHintWhenConnected: Bool = false
  var connectAccessibilityIdentifier: String = "GitHub.AuthRecovery.Connect"
  var onConnected: (@MainActor () async -> Void)? = nil
  var onRetry: (() -> Void)? = nil

  private var shouldSwitch: Bool {
    guard forCloudLaunch, let account = cloudStore.account else { return false }
    return account.hasSwitchableGitHubHold || account.hasYoungGitHubLogin
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Button {
          Task { @MainActor in
            if shouldSwitch {
              await connection.switchAccount(forCloudLaunch: forCloudLaunch)
            } else {
              await connection.connect(forCloudLaunch: forCloudLaunch)
            }
            if connection.state.isConnected && connection.problem == nil {
              await onConnected?()
            }
          }
        } label: {
          HStack(spacing: 6) {
            if connection.connecting {
              ProgressView().controlSize(.mini).tint(.white)
            } else {
              Image("ProviderGitHub")
                .renderingMode(.template)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: 13, height: 13)
            }
            Text(connection.connecting ? (shouldSwitch ? "Switching…" : "Connecting…") : (shouldSwitch ? "Switch GitHub account" : "Connect GitHub"))
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
        .disabled(connection.connecting)
        .accessibilityIdentifier(connectAccessibilityIdentifier)

        if let onRetry {
          Button("Retry", action: onRetry)
            .buttonStyle(ADEKitButtonStyle())
            .disabled(connection.connecting)
        }
      }

      GitHubSignInInsteadButton(forCloudLaunch: forCloudLaunch) {
        await onConnected?()
      }

      if showHostCliHintWhenConnected && connection.state.isConnected {
        Text("If your computer uses GitHub CLI only, run gh auth login on it and retry.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }

      if let problem = connection.problem {
        Text(problem)
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// One state from `githubDirectStateCopy`, with its buttons. "Connect GitHub"
/// starts the sign-in here; a link opens GitHub.
struct GitHubStateCard: View {
  let copy: GitHubDirectStateCopy
  var onReturnFromGitHub: (() -> Void)? = nil
  @ObservedObject private var connection = GitHubAccountConnection.shared
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var openedGitHubLink = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        ADEBrandTile(brand: .github, size: 30)
        Text(copy.title)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
      }
      Text(copy.body)
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      if let problem = connection.problem {
        Text(problem)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
      if copy.primary != nil || copy.secondary != nil {
        HStack(spacing: 12) {
          if let primary = copy.primary { button(primary, prominent: true) }
          if let secondary = copy.secondary { button(secondary, prominent: false) }
          Spacer(minLength: 0)
        }
        .padding(.top, 2)
        if copy.primary?.isConnect == true || copy.secondary?.isConnect == true {
          GitHubSignInInsteadButton()
        }
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: nil)
    .accessibilityElement(children: .contain)
    .onChange(of: scenePhase) { _, phase in
      guard phase == .active, openedGitHubLink else { return }
      openedGitHubLink = false
      GitHubDirectClient.invalidateDiagnosesIfInitialized()
      onReturnFromGitHub?()
    }
  }

  @ViewBuilder
  private func button(_ action: GitHubDirectStateAction, prominent: Bool) -> some View {
    switch action {
    case .connect(let label):
      Button {
        Task { await connection.connect() }
      } label: {
        HStack(spacing: 6) {
          if connection.connecting { ProgressView().controlSize(.mini).tint(prominent ? .white : nil) }
          Text(connection.connecting ? "Connecting…" : label)
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: prominent))
      .disabled(connection.connecting)
    case .install(let label):
      Button {
        Task { await connection.connect(mode: .install) }
      } label: {
        HStack(spacing: 6) {
          if connection.connecting { ProgressView().controlSize(.mini).tint(prominent ? .white : nil) }
          Text(connection.connecting ? "Opening GitHub…" : label)
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: prominent))
      .disabled(connection.connecting)
    case .link(let label, let url):
      Button(label) {
        openedGitHubLink = true
        GitHubDirectClient.invalidateDiagnosesIfInitialized()
        openURL(url)
      }
      .buttonStyle(ADEKitButtonStyle(prominent: prominent))
    }
  }
}

// MARK: - List model

@MainActor
final class PrDirectPullsModel: ObservableObject {
  static let refreshInterval: Duration = .seconds(60)
  static let personStateWait: TimeInterval = 5 * 60

  @Published private(set) var pulls: [GitHubDirectPull] = []
  @Published private(set) var error: GitHubDirectError?
  @Published private(set) var loaded = false
  @Published private(set) var refreshing = false
  /// More open PRs exist than the five pages read.
  @Published private(set) var truncated = false

  func loadedPull(_ repo: GitHubDirectRepoRef, number: Int) -> GitHubDirectPull? {
    guard repoKey == repo.key else { return nil }
    return pulls.first { $0.number == number }
  }

  /// GitHub has said something worth showing about `repo`: its open PRs, or
  /// what the person has to do first. Not a failure that a retry may fix.
  func hasAnswer(for repo: GitHubDirectRepoRef) -> Bool {
    guard repoKey == repo.key, loaded else { return false }
    guard let error else { return true }
    return !pulls.isEmpty || githubDirectIsPersonState(error.kind)
  }

  private var repoKey: String?
  private var nextBackgroundAt: Date = .distantPast
  /// The repository of the read in flight, and which read is the newest.
  private var inFlightKey: String?
  private var generation = 0

  /// One read. A timed read (`background`) is skipped while a person state
  /// or a rate limit says to wait.
  func load(_ repo: GitHubDirectRepoRef, background: Bool) async {
    if repoKey != repo.key {
      repoKey = repo.key
      pulls = []
      error = nil
      loaded = false
      truncated = false
      nextBackgroundAt = .distantPast
    }
    if background && Date() < nextBackgroundAt { return }
    // One read per repository; a read of the old repository does not hold
    // up the new one (its answer is dropped below).
    guard inFlightKey != repo.key else { return }
    generation += 1
    let current = generation
    inFlightKey = repo.key
    refreshing = true
    defer {
      if generation == current {
        inFlightKey = nil
        refreshing = false
      }
    }
    let result = await GitHubDirectClient.shared.listPulls(repo, background: background)
    guard repoKey == repo.key, generation == current else { return }
    loaded = true
    switch result {
    case .success(let answer):
      if pulls != answer.pulls { pulls = answer.pulls }
      truncated = answer.truncated
      error = nil
      nextBackgroundAt = .distantPast
    case .failure(let failure):
      // A paused background read keeps the list and says nothing new.
      if failure.reason == "background_paused" {
        nextBackgroundAt = failure.retryAt ?? Date().addingTimeInterval(60)
        if pulls.isEmpty { error = failure }
        return
      }
      error = failure
      if githubDirectIsPersonState(failure.kind) {
        pulls = []
        nextBackgroundAt = Date().addingTimeInterval(Self.personStateWait)
      } else if let retryAt = failure.retryAt {
        nextBackgroundAt = max(retryAt, Date().addingTimeInterval(60))
      }
    }
  }
}

/// Runs the list's reads while the view is on screen, in the tab that shows,
/// and the app is in front: one at once, then one every 60 s. A new sign-in or
/// an App install starts over.
private struct PrDirectPollModifier: ViewModifier {
  let repo: GitHubDirectRepoRef
  @ObservedObject var model: PrDirectPullsModel
  @ObservedObject private var connection = GitHubAccountConnection.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.tabIsActive) private var tabIsActive

  private struct Key: Equatable {
    let repo: String
    let active: Bool
    let login: String?
    let installations: Int
  }

  func body(content: Content) -> some View {
    let active = scenePhase == .active && tabIsActive
    content.task(id: Key(repo: repo.key, active: active, login: connection.state.login, installations: connection.installationsRevision)) {
      guard active else { return }
      await model.load(repo, background: false)
      while !Task.isCancelled {
        try? await Task.sleep(for: PrDirectPullsModel.refreshInterval)
        guard !Task.isCancelled else { return }
        await model.load(repo, background: true)
      }
    }
  }
}

extension View {
  func prDirectPolling(_ repo: GitHubDirectRepoRef, model: PrDirectPullsModel) -> some View {
    modifier(PrDirectPollModifier(repo: repo, model: model))
  }
}

/// A direct PR as a row of the PRs list, so it draws with `PrRowCard`.
func prDirectListItem(_ pull: GitHubDirectPull, repo: GitHubDirectRepoRef) -> GitHubPrListItem {
  GitHubPrListItem(
    id: "github-direct:\(repo.key)#\(pull.number)",
    scope: "repo",
    repoOwner: repo.owner,
    repoName: repo.name,
    githubPrNumber: pull.number,
    githubUrl: pull.htmlUrl ?? "",
    title: pull.title,
    state: pull.merged ? "merged" : pull.state,
    isDraft: pull.draft,
    baseBranch: pull.baseRef.isEmpty ? nil : pull.baseRef,
    headBranch: pull.headRef.isEmpty ? nil : pull.headRef,
    author: pull.author,
    createdAt: pull.createdAt ?? "",
    updatedAt: pull.updatedAt ?? pull.createdAt ?? "",
    linkedPrId: nil,
    linkedGroupId: nil,
    linkedLaneId: nil,
    linkedLaneName: nil,
    adeKind: nil,
    workflowDisplayState: nil,
    cleanupState: nil,
    labels: pull.labels.map { PrLabel(name: $0, color: "", description: nil) },
    isBot: false,
    commentCount: 0
  )
}

// MARK: - Rows inside a list

/// The direct list as rows of a `List`: the PRs tab uses it when no
/// computer with the project is online. `computerName` names the computer
/// the lane info waits for.
struct PrDirectPullRows: View {
  let repo: GitHubDirectRepoRef
  let computerName: String?
  @ObservedObject var model: PrDirectPullsModel
  /// The PRs header's search, applied to the open PRs read from GitHub.
  var searchText = ""
  /// The PR shown beside the list on the Duo's inner display, marked like a
  /// selected row of the machine's list.
  var selectedNumber: Int? = nil
  let onOpen: (GitHubDirectPull) -> Void
  @ObservedObject private var connection = GitHubAccountConnection.shared

  private var shown: [GitHubDirectPull] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return model.pulls }
    return model.pulls.filter { pull in
      pull.title.lowercased().contains(query)
        || "#\(pull.number)".contains(query)
        || pull.headRef.lowercased().contains(query)
        || (pull.author?.lowercased().contains(query) ?? false)
    }
  }

  var body: some View {
    Section {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "icloud")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
        Text(laneLine)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
      .adeFlatRow(separator: .hidden)
      if let error = model.error {
        if let copy = githubDirectStateCopy(error, owner: repo.owner, name: repo.name, githubLogin: connection.state.login) {
          GitHubStateCard(copy: copy) {
            Task { await model.load(repo, background: false) }
          }
          .adeFlatRow(separator: .hidden)
        } else {
          // A failure with no state of its own (GitHub refused the request).
          Text("GitHub did not return this list. Pull down to try again.")
            .font(.footnote)
            .foregroundStyle(ADEColor.warning)
            .fixedSize(horizontal: false, vertical: true)
            .adeFlatRow(separator: .hidden)
        }
      }
      if !model.loaded && model.error == nil {
        ForEach(0..<3, id: \.self) { _ in PrRowCardSkeleton().adeFlatRow() }
      } else if model.loaded && model.error == nil && model.pulls.isEmpty {
        PrFlatEmptyRow(title: "No open pull requests", message: "\(repo.fullName) on GitHub")
          .adeFlatRow(separator: .hidden)
      } else if !model.pulls.isEmpty && shown.isEmpty {
        PrFlatEmptyRow(title: "No open pull request matches", message: "\"\(searchText)\" in \(repo.fullName)")
          .adeFlatRow(separator: .hidden)
      }
    }
    if !shown.isEmpty {
      Section {
        ForEach(shown) { pull in
          Button {
            onOpen(pull)
          } label: {
            PrRowCard(item: prDirectListItem(pull, repo: repo))
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selectedNumber == pull.number ? .isSelected : [])
          // Before `adeFlatRow`: the innermost row background wins.
          .listRowBackground(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .fill(selectedNumber == pull.number ? ADEColor.accent.opacity(0.14) : Color.clear)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
          )
          .adeFlatRow()
        }
        if model.truncated {
          Link(destination: URL(string: "https://github.com/\(repo.owner)/\(repo.name)/pulls")!) {
            Text("More pull requests on GitHub")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.accent)
          }
          .adeFlatRow(separator: .hidden)
        }
      } header: {
        // Rows kept from an earlier read while the last one failed.
        ADEFlatSectionHeader("Open on GitHub", detail: model.error == nil ? "\(shown.count)" : "\(shown.count) · may be out of date")
      }
    }
  }

  private var laneLine: String {
    if let computerName, !computerName.isEmpty {
      return "From GitHub. Lane info shows when \(computerName) is online."
    }
    return "From GitHub. Lane info shows when a computer with this project is online."
  }
}

// MARK: - A screen of its own (project home)

/// The open PRs of a project with no computer online, pushed from the
/// project home.
struct PrDirectListScreen: View {
  let repo: GitHubDirectRepoRef
  let computerName: String?
  @StateObject private var model = PrDirectPullsModel()
  @State private var opened: GitHubDirectPull?

  var body: some View {
    List {
      PrDirectPullRows(repo: repo, computerName: computerName, model: model) { opened = $0 }
    }
    .adeFlatList()
    .refreshable { await model.load(repo, background: false) }
    .navigationTitle("Pull requests")
    .navigationBarTitleDisplayMode(.inline)
    .navigationDestination(item: $opened) { pull in
      PrDirectDetailScreen(repo: repo, number: pull.number, initialPull: pull, computerName: computerName)
    }
    .prDirectPolling(repo, model: model)
  }
}

// MARK: - Detail

/// One PR read straight from GitHub: its description, checks, reviews and
/// comments. Changes open on GitHub; lane work waits for a computer.
struct PrDirectDetailScreen: View {
  let repo: GitHubDirectRepoRef
  let number: Int
  let initialPull: GitHubDirectPull?
  let computerName: String?
  /// The part the person asked for. This page is one scroll, so it opens there.
  let initialTab: PrDetailTab

  @Environment(\.openURL) private var openURL
  @ObservedObject private var connection = GitHubAccountConnection.shared
  @State private var copy: Copy
  @State private var error: GitHubDirectError?
  @State private var loading = false

  /// Everything read of the PR. Kept in memory, so the PR opened again draws
  /// it at once and is brought up to date in place.
  private struct Copy {
    var detail: GitHubDirectPullDetail?
    var mergeState: GitHubDirectPullMergeState?
    var checks: GitHubDirectChecks?
    var reviews: [GitHubDirectReview] = []
    var comments: [GitHubDirectComment] = []
    var files: [PrFile] = []
    var filesTruncated = false
    /// A checks, reviews, comments or files read failed: that section is
    /// from an earlier read, or empty.
    var partial = false
  }

  private var detail: GitHubDirectPullDetail? { copy.detail }
  private var mergeState: GitHubDirectPullMergeState? { copy.mergeState }
  private var checks: GitHubDirectChecks? { copy.checks }
  private var reviews: [GitHubDirectReview] { copy.reviews }
  private var comments: [GitHubDirectComment] { copy.comments }
  private var files: [PrFile] { copy.files }
  private var filesTruncated: Bool { copy.filesTruncated }
  private var partial: Bool { copy.partial }
  @State private var diffs = PrDiffPlaces()
  @State private var shownInitialTab = false
  @State private var toast: ADEToastMessage?
  @State private var actionBusy = false
  @State private var actionError: GitHubDirectError?
  @State private var mergeDialogPresented = false
  @State private var mergeDialogBypass = false
  @State private var closeConfirmPresented = false
  @State private var commentSheetPresented = false
  @State private var reviewSheetPresented = false
  @State private var loadGeneration = 0
  @State private var pendingReload = false

  init(
    repo: GitHubDirectRepoRef,
    number: Int,
    initialPull: GitHubDirectPull?,
    computerName: String?,
    initialTab: PrDetailTab = .overview
  ) {
    self.repo = repo
    self.number = number
    self.initialPull = initialPull
    self.computerName = computerName
    self.initialTab = initialTab
    _copy = State(initialValue: ScreenMemory.shared.value(Self.memoryKey(repo, number), scope: Self.memoryScope) ?? Copy())
  }

  private static func memoryKey(_ repo: GitHubDirectRepoRef, _ number: Int) -> String {
    "pr-direct:\(repo.key)#\(number)"
  }

  /// What one GitHub sign-in may read, another may not.
  private static var memoryScope: String {
    "github:\(GitHubAccountConnection.shared.state.login ?? "")"
  }

  /// Nil while the part has nothing to show.
  private var initialSection: String? {
    switch initialTab {
    case .overview: return nil
    case .files: return files.isEmpty ? nil : "files"
    case .checks: return shownChecks == nil ? nil : "checks"
    case .activity: return !reviews.isEmpty ? "reviews" : comments.isEmpty ? nil : "comments"
    }
  }

  private var shownChecks: GitHubDirectChecks? {
    checks.flatMap { $0.runs.isEmpty && $0.statuses.isEmpty ? nil : $0 }
  }

  var body: some View {
    ScrollViewReader { proxy in
      page
        .onChange(of: loading) {
          guard !loading, detail != nil, !shownInitialTab else { return }
          // A part that failed to load can still show after a refresh.
          shownInitialTab = initialSection != nil || !partial
          if let initialSection { proxy.scrollTo(initialSection, anchor: .top) }
        }
    }
  }

  private var availableMergeMethods: [PrMergeMethodOption] {
    if let raw = mergeState?.allowedMergeMethods, !raw.isEmpty {
      let allowed = PrMergeMethodOption.allCases.filter { raw.contains($0.rawValue) }
      if !allowed.isEmpty { return allowed }
    }
    return PrMergeMethodOption.allCases
  }

  private var directNextStep: PrNextStep? {
    guard let current = detail?.pull ?? initialPull else { return nil }
    let state = current.merged ? "merged" : current.draft ? "draft" : current.state
    let mergeStateStatus: PrMergeStateStatus? = mergeState?.mergeStateStatus
      ?? detail?.mergeableState.flatMap { PrMergeStateStatus(rawValue: $0.lowercased()) }
    var failing = 0
    var pending = 0
    var passing = 0
    if let checks {
      for run in checks.runs {
        let s = run.status.lowercased()
        let c = (run.conclusion ?? "").lowercased()
        if s != "completed" { pending += 1 }
        else if ["failure", "timed_out", "action_required", "startup_failure", "cancelled"].contains(c) { failing += 1 }
        else if c == "success" { passing += 1 }
      }
      for st in checks.statuses {
        let s = st.state.lowercased()
        if s == "pending" { pending += 1 }
        else if s == "failure" || s == "error" { failing += 1 }
        else if s == "success" { passing += 1 }
      }
    }
    var latestByReviewer: [String: String] = [:]
    for r in reviews {
      guard let login = r.author else { continue }
      let st = r.state.uppercased()
      if st == "COMMENTED" || st == "PENDING" { continue }
      latestByReviewer[login] = st
    }
    let changesRequested = latestByReviewer.compactMap { $0.value == "CHANGES_REQUESTED" ? $0.key : nil }
    let checksStatus = failing > 0 ? "failing" : pending > 0 ? "pending" : passing > 0 ? "passing" : "none"
    return PrNextStep.resolve(PrNextStepInput(
      state: state,
      mergeStateStatus: mergeStateStatus,
      mergeConflicts: mergeStateStatus == .dirty || detail?.mergeable == false,
      behindBaseBy: nil,
      mergeabilityComputing: mergeState?.mergeableUnknown == true || mergeStateStatus == .unknown || (mergeState == nil && detail?.mergeable == nil),
      checksStatus: checksStatus,
      failingChecks: failing,
      pendingChecks: pending,
      passingChecks: passing,
      reviewDecision: mergeState?.reviewDecision,
      approvalsCount: mergeState?.approvalsCount,
      requiredApprovals: mergeState?.requiredApprovals,
      changesRequestedBy: changesRequested,
      unresolvedThreads: 0,
      canBypass: mergeState?.canBypass,
      autoMergeAllowed: mergeState?.autoMergeAllowed,
      autoMergeEnabled: mergeState?.autoMergeEnabled ?? false,
      autoMergeMethod: mergeState?.autoMergeMethod,
      baseBranch: current.baseRef
    ))
  }

  private var page: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        if let current = detail?.pull ?? initialPull { header(current) }
        if let actionError {
          if (actionError.kind == .forbidden || actionError.kind == .invalidRequest),
             let rawMessage = actionError.message, !rawMessage.isEmpty {
            Text(rawMessage)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.danger)
              .fixedSize(horizontal: false, vertical: true)
          } else if let copy = githubDirectStateCopy(actionError, owner: repo.owner, name: repo.name, githubLogin: connection.state.login) {
            GitHubStateCard(copy: copy) {
              self.actionError = nil
              Task { await load(force: true) }
            }
          } else {
            Text(actionError.message ?? "GitHub refused that action.")
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.danger)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        if let current = detail?.pull ?? initialPull, let step = directNextStep {
          mergeAndActionsCard(current: current, step: step)
        }
        if let error {
          if let copy = githubDirectStateCopy(error, owner: repo.owner, name: repo.name, githubLogin: connection.state.login) {
            GitHubStateCard(copy: copy) {
              Task { await load() }
            }
          } else {
            Text(detail == nil
              ? "GitHub did not return this PR. Pull down to try again."
              : "GitHub did not return the latest of this PR, so this may be out of date. Pull down to try again.")
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.warning)
              .fixedSize(horizontal: false, vertical: true)
          }
          // The header has this button, and there is no header without a pull request.
          if detail == nil, initialPull == nil,
             let url = prGitHubUrl(repoOwner: repo.owner, repoName: repo.name, githubPrNumber: number) {
            openOnGitHub(url)
          }
        }
        if let detail {
          // Strip only HTML comments here: unlike the synced overview, this
          // direct screen has no separate bot-digest section, so bot summary
          // blocks in the description stay visible.
          let cleaned = prStripHtmlComments(detail.body).trimmingCharacters(in: .whitespacesAndNewlines)
          section("Description") {
            if cleaned.isEmpty {
              Text("No description.")
                .font(.footnote)
                .foregroundStyle(ADEColor.textMuted)
            } else {
              PrFlatDescription(text: cleaned)
            }
          }
        } else if loading {
          section("Description") {
            PrDescriptionSkeleton()
          }
        }
        if !files.isEmpty {
          let fileHeading = filesTruncated
            ? "Files (\(files.count)+)"
            : "Files (\(files.count))"
          section(fileHeading) {
            ForEach(Array(files.enumerated()), id: \.element.filename) { index, file in
              NavigationLink {
                PrFileDiffPage(
                  files: files,
                  initialIndex: index,
                  canOpenFiles: false,
                  diffs: diffs,
                  onOpenFile: { _ in },
                  onCopyPath: {
                    UIPasteboard.general.string = $0.filename
                    ADEHaptics.success()
                    toast = ADEToastMessage(text: "Path copied")
                  }
                )
              } label: {
                HStack(spacing: 8) {
                  PrFileRow(file: file)
                  Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ADEColor.textMuted)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            if filesTruncated {
              Text("Showing the first \(files.count) files. Open on GitHub to view all changed files.")
                .font(.system(size: 12))
                .foregroundStyle(ADEColor.textMuted)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          .id("files")
        }
        if let shownChecks {
          section("Checks") { checksList(shownChecks) }
            .id("checks")
        }
        if !reviews.isEmpty {
          section("Reviews") {
            ForEach(reviews) { review in
              entry(author: review.author, meta: prDirectReviewState(review.state), text: review.body, when: review.submittedAt)
            }
          }
          .id("reviews")
        }
        if !comments.isEmpty {
          section("Comments") {
            ForEach(comments) { comment in
              entry(
                author: comment.author,
                meta: comment.path.map { path in comment.line.map { "\(path):\($0)" } ?? path },
                text: comment.body,
                when: comment.createdAt
              )
            }
          }
          .id("comments")
        }
        if partial {
          Text("Some parts of this PR did not load. Pull down to try again.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.warning)
            .fixedSize(horizontal: false, vertical: true)
        }
        footer
      }
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .padding(.bottom, 28)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .navigationTitle(Text(verbatim: "#\(number)"))
    .navigationBarTitleDisplayMode(.inline)
    .adeToast($toast)
    .refreshable { await load() }
    .task(id: number) { await load() }
    .alert(
      mergeDialogBypass ? "Bypass rules and merge?" : "Merge pull request #\(number)?",
      isPresented: $mergeDialogPresented
    ) {
      ForEach(availableMergeMethods) { method in
        Button(mergeDialogBypass ? "\(method.title), bypassing rules" : method.title, role: mergeDialogBypass ? .destructive : nil) {
          Task { await performDirectMerge(method: method, bypassRules: mergeDialogBypass) }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      if let step = directNextStep, !step.mergeAnyway.skips.isEmpty {
        Text("Merging now skips: \(step.mergeAnyway.skips.joined(separator: ", ")).")
      } else {
        Text("GitHub merges this pull request directly.")
      }
    }
    .alert("Close pull request #\(number)?", isPresented: $closeConfirmPresented) {
      Button("Close pull request", role: .destructive) {
        Task { await performDirectStateChange("closed") }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("The branch stays on GitHub. You can reopen the pull request later.")
    }
    .sheet(isPresented: $commentSheetPresented) {
      PrDirectCommentSheet { body in
        await performDirectComment(body)
      }
      .presentationDetents([.medium, .large])
    }
    .sheet(isPresented: $reviewSheetPresented) {
      PrDirectReviewSheet { event, body in
        await performDirectReview(event: event, body: body)
      }
      .presentationDetents([.medium, .large])
    }
  }

  @ViewBuilder
  private func mergeAndActionsCard(current: GitHubDirectPull, step: PrNextStep) -> some View {
    let isOpen = !current.merged && current.state == "open"
    let isDraft = current.draft && isOpen
    section("Merge & actions") {
      VStack(alignment: .leading, spacing: 10) {
        Text(step.headline)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        if let detailText = step.detail {
          Text(detailText)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        if !step.chips.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(step.chips) { chip in
              let (icon, color): (String, Color) = switch chip.state {
              case .pass: ("checkmark.circle.fill", ADEColor.success)
              case .fail: ("xmark.circle.fill", ADEColor.danger)
              case .pending: ("clock.fill", ADEColor.warning)
              case .neutral: ("circle", ADEColor.textMuted)
              }
              HStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 11, weight: .semibold)).foregroundStyle(color)
                Text(chip.label).font(.system(size: 12.5)).foregroundStyle(ADEColor.textPrimary)
              }
            }
          }
        }
        if isOpen && !isDraft {
          HStack(spacing: 8) {
            if step.primary == .merge {
              Button {
                mergeDialogBypass = false
                mergeDialogPresented = true
              } label: {
                Label("Merge…", systemImage: "arrow.triangle.merge")
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.success, adaptive: true))
              .disabled(actionBusy)
            } else if step.primary == .updateBranch {
              Button {
                Task { await performDirectUpdateBranch() }
              } label: {
                Label("Update branch", systemImage: "arrow.triangle.2.circlepath")
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true, adaptive: true))
              .disabled(actionBusy)
            } else if let primary = step.primary, primary != .fixChecks, primary != .reopen,
                      let url = current.htmlUrl {
              Button {
                if let target = URL(string: url) { UIApplication.shared.open(target) }
              } label: {
                Label("Open on GitHub", systemImage: "arrow.up.right.square")
              }
              .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
            }
            if step.mergeAnyway.visible && !step.mergeAnyway.blocked {
              Button(role: step.mergeAnyway.bypass ? .destructive : nil) {
                mergeDialogBypass = step.mergeAnyway.bypass
                mergeDialogPresented = true
              } label: {
                Label(step.mergeAnyway.bypass ? "Bypass & merge…" : "Merge anyway…", systemImage: "arrow.triangle.merge")
              }
              .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
              .disabled(actionBusy)
            }
          }
          if step.mergeAnyway.visible && step.mergeAnyway.blocked, let reason = step.mergeAnyway.blockedReason {
            Text(reason)
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        HStack(spacing: 8) {
          Button {
            commentSheetPresented = true
          } label: {
            Label("Comment", systemImage: "text.bubble")
          }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .disabled(actionBusy)
          if isOpen {
            Button {
              reviewSheetPresented = true
            } label: {
              Label("Review", systemImage: "checkmark.bubble")
            }
            .buttonStyle(ADEKitButtonStyle(adaptive: true))
            .disabled(actionBusy)
            Button(role: .destructive) {
              closeConfirmPresented = true
            } label: {
              Label("Close", systemImage: "xmark.circle")
            }
            .buttonStyle(ADEKitButtonStyle(adaptive: true))
            .disabled(actionBusy)
          } else if !current.merged && current.state == "closed" {
            Button {
              Task { await performDirectStateChange("open") }
            } label: {
              Label("Reopen", systemImage: "arrow.uturn.backward.circle")
            }
            .buttonStyle(ADEKitButtonStyle(adaptive: true))
            .disabled(actionBusy)
          }
        }
      }
    }
  }

  private func performDirectMerge(method: PrMergeMethodOption, bypassRules: Bool) async {
    guard !actionBusy else { return }
    actionBusy = true
    actionError = nil
    defer { actionBusy = false }
    let res = await GitHubDirectClient.shared.mergePull(
      repo,
      number: number,
      method: method.rawValue,
      expectedHeadSha: mergeState?.headSha ?? detail?.pull.headSha,
      bypassRules: bypassRules,
      pullRequestNodeId: mergeState?.nodeId ?? detail?.nodeId
    )
    switch res {
    case .success:
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Merged PR #\(number)")
      await load(force: true)
    case .failure(let err):
      actionError = err
    }
  }

  private func performDirectUpdateBranch() async {
    guard !actionBusy else { return }
    actionBusy = true
    actionError = nil
    defer { actionBusy = false }
    let res = await GitHubDirectClient.shared.updatePullBranch(
      repo,
      number: number,
      expectedHeadSha: mergeState?.headSha ?? detail?.pull.headSha
    )
    switch res {
    case .success:
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Branch updated with base")
      await load(force: true)
    case .failure(let err):
      actionError = err
    }
  }

  private func performDirectStateChange(_ state: String) async {
    guard !actionBusy else { return }
    actionBusy = true
    actionError = nil
    defer { actionBusy = false }
    let res = await GitHubDirectClient.shared.setPullState(repo, number: number, state: state)
    switch res {
    case .success(let updated):
      loadGeneration &+= 1
      copy.detail = updated
      ADEHaptics.success()
      toast = ADEToastMessage(text: state == "closed" ? "Closed PR #\(number)" : "Reopened PR #\(number)")
      await load(force: true)
    case .failure(let err):
      actionError = err
    }
  }

  private func performDirectComment(_ body: String) async -> String? {
    guard !actionBusy else { return "Another action is already in progress." }
    actionBusy = true
    actionError = nil
    defer { actionBusy = false }
    let res = await GitHubDirectClient.shared.createPullComment(repo, number: number, body: body)
    switch res {
    case .success:
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Comment posted")
      await load(force: true)
      return nil
    case .failure(let err):
      actionError = err
      return err.message ?? "Could not post comment."
    }
  }

  private func performDirectReview(event: PrReviewEventOption, body: String?) async -> String? {
    guard !actionBusy else { return "Another action is already in progress." }
    actionBusy = true
    actionError = nil
    defer { actionBusy = false }
    let res = await GitHubDirectClient.shared.submitPullReview(repo, number: number, event: event.rawValue, body: body)
    switch res {
    case .success:
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Review submitted")
      await load(force: true)
      return nil
    case .failure(let err):
      actionError = err
      return err.message ?? "Could not submit review."
    }
  }

  private func header(_ current: GitHubDirectPull) -> some View {
    let stateLabel = current.merged ? "merged" : current.draft ? "draft" : current.state
    let stateTitle = current.merged ? "Merged" : current.draft ? "Draft" : current.state == "closed" ? "Closed" : "Open"
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: prStateSymbol(stateLabel))
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(prStateColor(stateLabel))
        Text(stateTitle)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(prStateColor(stateLabel))
        Text(verbatim: "#\(current.number)")
          .font(.adeMono(12, weight: .medium))
          .foregroundStyle(ADEColor.textMuted)
      }
      Text(current.title)
        .font(.system(size: 19, weight: .bold))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 6) {
        Text(current.headRef)
          .font(.adeMono(12))
          .lineLimit(1)
          .truncationMode(.middle)
        Image(systemName: "arrow.right")
          .font(.system(size: 9, weight: .semibold))
        Text(current.baseRef)
          .font(.adeMono(12))
          .lineLimit(1)
      }
      .foregroundStyle(ADEColor.textSecondary)
      HStack(spacing: 10) {
        if let author = current.author {
          Text(author).font(.system(size: 12.5)).foregroundStyle(ADEColor.textSecondary)
        }
        if let detail, let additions = detail.additions, let deletions = detail.deletions {
          Text("+\(additions)").font(.adeMono(12)).foregroundStyle(ADEColor.success)
          Text("−\(deletions)").font(.adeMono(12)).foregroundStyle(ADEColor.danger)
        }
        if let files = detail?.changedFiles {
          Text(files == 1 ? "1 file" : "\(files) files").font(.system(size: 12.5)).foregroundStyle(ADEColor.textMuted)
        }
      }
      if let url = current.htmlUrl.flatMap(URL.init(string:)) {
        openOnGitHub(url).padding(.top, 4)
      }
    }
  }

  private func openOnGitHub(_ url: URL) -> some View {
    Button {
      openURL(url)
    } label: {
      Label("Open on GitHub", systemImage: "arrow.up.right.square")
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true))
  }

  private var footer: some View {
    Text(computerName.map { "Connected directly to GitHub. Lane info shows when \($0) is online." }
      ?? "Connected directly to GitHub. Lane info shows when a computer with this project is online.")
      .font(.system(size: 12))
      .foregroundStyle(ADEColor.textMuted)
      .fixedSize(horizontal: false, vertical: true)
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
      VStack(alignment: .leading, spacing: 10) { content() }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .adeKitCard(padding: nil)
    }
  }

  @ViewBuilder
  private func checksList(_ checks: GitHubDirectChecks) -> some View {
    ForEach(checks.runs) { run in
      checkRow(name: run.name, state: run.conclusion ?? run.status, url: run.htmlUrl)
    }
    ForEach(checks.statuses) { status in
      checkRow(name: status.context, state: status.state, url: status.targetUrl)
    }
  }

  private func checkRow(name: String, state: String, url: String?) -> some View {
    let (symbol, color) = prDirectCheckGlyph(state)
    return HStack(spacing: 8) {
      Image(systemName: symbol)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(color)
        .frame(width: 16)
        // The glyph is the check's only state on screen.
        .accessibilityLabel(state.replacingOccurrences(of: "_", with: " "))
      Text(name)
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
      Spacer(minLength: 8)
      if let url = url.flatMap(URL.init(string:)) {
        Button {
          openURL(url)
        } label: {
          Image(systemName: "arrow.up.right")
            .font(.system(size: 11, weight: .semibold))
            // A wider target that keeps the row's height. It is as tall as
            // one row plus the gap, so it never covers the next check's.
            .frame(width: 44, height: 28)
            .contentShape(Rectangle())
        }
        .padding(.vertical, -5)
        .padding(.trailing, -14)
        .buttonStyle(.plain)
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityLabel("Open \(name) on GitHub")
      }
    }
  }

  private func entry(author: String?, meta: String?, text: String, when: String?) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        Text(author ?? "Someone")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        if let meta, !meta.isEmpty {
          Text(meta).font(.system(size: 12)).foregroundStyle(ADEColor.textMuted).lineLimit(1).truncationMode(.middle)
        }
        Spacer(minLength: 0)
        Text(prCompactRelativeTime(when)).font(.system(size: 12)).foregroundStyle(ADEColor.textMuted)
      }
      let cleaned = prStripHtmlComments(text).trimmingCharacters(in: .whitespacesAndNewlines)
      if !cleaned.isEmpty {
        PrMarkdownRenderer(markdown: cleaned)
      }
    }
  }

  private func load(force: Bool = false) async {
    if loading {
      if force { pendingReload = true }
      return
    }
    loading = true
    loadGeneration &+= 1
    let myGen = loadGeneration
    defer {
      loading = false
      if pendingReload {
        pendingReload = false
        Task { await load(force: false) }
      }
    }
    let client = GitHubDirectClient.shared
    let headChanged: Bool
    switch await client.getPull(repo, number: number) {
    case .success(let value):
      guard myGen == loadGeneration else { return }
      headChanged = copy.detail?.pull.headSha != value.pull.headSha
      // The checks and merge state belong to one commit.
      if headChanged {
        copy.checks = nil
        copy.mergeState = nil
      }
      copy.detail = value
      error = nil
    case .failure(let failure):
      guard myGen == loadGeneration else { return }
      error = failure
      return
    }
    guard !Task.isCancelled, myGen == loadGeneration, let sha = detail?.pull.headSha else { return }
    async let mergeStateAnswer = client.getPullMergeState(repo, number: number)
    async let checkAnswer = client.listChecks(repo, sha: sha)
    async let reviewAnswer = client.listReviews(repo, number: number)
    async let commentAnswer = client.listComments(repo, number: number)
    async let fileAnswer = client.listPullFiles(repo, number: number)
    // The parts land together: one at a time, each pushed down the one below
    // it that was already being read. A part that failed keeps what it had.
    var next = copy
    next.partial = false
    switch await mergeStateAnswer {
    case .success(let value):
      next.mergeState = value
    case .failure:
      next.partial = true
      if headChanged { next.mergeState = nil }
    }
    switch await checkAnswer {
    case .success(let value): next.checks = value
    case .failure: next.partial = true
    }
    switch await reviewAnswer {
    case .success(let value): next.reviews = value.filter { !$0.body.isEmpty || $0.state != "COMMENTED" }
    case .failure: next.partial = true
    }
    switch await commentAnswer {
    case .success(let value): next.comments = value
    case .failure: next.partial = true
    }
    switch await fileAnswer {
    case .success(let value):
      next.files = value.files
      next.filesTruncated = value.truncated
    case .failure:
      next.partial = true
    }
    guard !Task.isCancelled, myGen == loadGeneration else { return }
    copy = next
    ScreenMemory.shared.store(copy, Self.memoryKey(repo, number), scope: Self.memoryScope)
  }
}

func prDirectReviewState(_ state: String) -> String {
  switch state.uppercased() {
  case "APPROVED": return "approved"
  case "CHANGES_REQUESTED": return "asked for changes"
  case "COMMENTED": return "commented"
  case "DISMISSED": return "dismissed"
  default: return state.lowercased()
  }
}

func prDirectCheckGlyph(_ state: String) -> (String, Color) {
  switch state.lowercased() {
  case "success", "neutral", "skipped": return ("checkmark.circle.fill", ADEColor.success)
  case "failure", "error", "timed_out", "action_required", "startup_failure": return ("xmark.circle.fill", ADEColor.danger)
  case "cancelled", "stale": return ("minus.circle", ADEColor.textMuted)
  default: return ("circle.dotted", ADEColor.warning)
  }
}

private struct PrDirectCommentSheet: View {
  @Environment(\.dismiss) private var dismiss
  let onSubmit: (String) async -> String?
  @State private var bodyText = ""
  @State private var submitting = false
  @State private var submitError: String?

  var body: some View {
    NavigationStack {
      Form {
        Section("Comment") {
          TextEditor(text: $bodyText)
            .frame(minHeight: 140)
            .disabled(submitting)
        }
        if let submitError {
          Section {
            Text(submitError)
              .font(.footnote)
              .foregroundStyle(ADEColor.danger)
          }
        }
      }
      .navigationTitle("Comment")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(submitting) }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitting ? "Posting…" : "Post") {
            let trimmed = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !submitting else { return }
            submitting = true
            submitError = nil
            Task {
              let err = await onSubmit(trimmed)
              submitting = false
              if let err {
                submitError = err
              } else {
                dismiss()
              }
            }
          }
          .disabled(submitting || bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }
}

private struct PrDirectReviewSheet: View {
  @Environment(\.dismiss) private var dismiss
  let onSubmit: (PrReviewEventOption, String?) async -> String?
  @State private var event: PrReviewEventOption = .approve
  @State private var bodyText = ""
  @State private var submitting = false
  @State private var submitError: String?

  var body: some View {
    NavigationStack {
      Form {
        Section("Verdict") {
          Picker("Verdict", selection: $event) {
            ForEach(PrReviewEventOption.allCases) { option in
              Text(option.title).tag(option)
            }
          }
          .pickerStyle(.segmented)
          .disabled(submitting)
        }
        Section("Summary") {
          TextEditor(text: $bodyText)
            .frame(minHeight: 120)
            .disabled(submitting)
        }
        if let submitError {
          Section {
            Text(submitError)
              .font(.footnote)
              .foregroundStyle(ADEColor.danger)
          }
        }
      }
      .navigationTitle("Submit review")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(submitting) }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitting ? "Submitting…" : "Submit") {
            let trimmed = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !submitting else { return }
            submitting = true
            submitError = nil
            Task {
              let err = await onSubmit(event, trimmed.isEmpty ? nil : trimmed)
              submitting = false
              if let err {
                submitError = err
              } else {
                dismiss()
              }
            }
          }
          .disabled(submitting || (event != .approve && bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        }
      }
    }
  }
}
