import SwiftUI

enum GitHubIssuesRoute: Hashable {
  case issue(GitHubIssueRow)
}

/// The GitHub Issues pane: a full-screen sheet with this project's issues
/// (list → detail), opened from the Work tab's ⋯ menu like the Linear pane.
struct GitHubIssuesPaneSheet: View {
  @Environment(\.dismiss) private var dismiss
  @StateObject private var store: GitHubIssuesPaneStore
  @State private var path: [GitHubIssuesRoute] = []
  @State private var started = false

  init(syncService: SyncService) {
    _store = StateObject(wrappedValue: GitHubIssuesPaneStore(sync: syncService))
  }

  var body: some View {
    NavigationStack(path: $path) {
      GitHubIssueListScreen(store: store, onClose: { dismiss() })
        .navigationDestination(for: GitHubIssuesRoute.self) { route in
          switch route {
          case let .issue(issue):
            if let repo = store.repo {
              GitHubIssueDetailScreen(repo: repo, initial: issue, store: store)
            }
          }
        }
    }
    .task {
      guard !started else { return }
      started = true
      await store.start()
    }
  }
}

// MARK: - List

struct GitHubIssueListScreen: View {
  @ObservedObject var store: GitHubIssuesPaneStore
  @ObservedObject private var accountGitHub = GitHubAccountConnection.shared
  var onClose: () -> Void
  /// Pick mode: tapping an issue hands it back to a launch or chat composer
  /// instead of opening its detail. The GitHub twin of Linear's
  /// `onAttachIssue`.
  var onPickIssue: ((GitHubIssueRow) -> Void)? = nil

  private var picking: Bool { onPickIssue != nil }

  /// A failed refresh for want of a GitHub sign-in offers the sign-in.
  private var needsGitHubSignIn: Bool {
    store.refreshError.map(isGitHubAuthErrorMessage) == true && !accountGitHub.state.isConnected
  }

  var body: some View {
    ListPlaceKeeper(place: store.place, rows: { store.visibleIssues.map(\.listId) }) { _, onScreen in
      List {
        content(onScreen)
      }
      .listStyle(.plain)
      .scrollContentBackground(.hidden)
      .scrollIndicators(.hidden)
      .refreshable {
        if store.repo == nil { await store.start() } else { await store.reload() }
      }
    }
    .adeRefreshNotice(store.refreshError, actionTitle: needsGitHubSignIn ? "Connect GitHub" : "Retry") {
      Task {
        if needsGitHubSignIn {
          await accountGitHub.connect()
          guard accountGitHub.state.isConnected else { return }
        }
        await store.start()
      }
    }
    .safeAreaInset(edge: .top, spacing: 0) { stateBar }
    .frame(maxWidth: 800)
    .frame(maxWidth: .infinity)
    .adeAtmosphericBackground(.sheet)
    .searchable(text: $store.query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter issues")
    .navigationTitle(picking ? "Attach issue" : (store.repo?.label ?? "GitHub issues"))
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { toolbar }
  }

  @ToolbarContentBuilder
  private var toolbar: some ToolbarContent {
    ToolbarItem(placement: .topBarLeading) {
      Button(action: onClose) {
        Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
      }
      .accessibilityLabel("Close GitHub issues")
    }
    ToolbarItem(placement: .topBarTrailing) {
      if let repo = store.repo, let url = URL(string: "https://github.com/\(repo.owner)/\(repo.name)/issues/new") {
        Link(destination: url) {
          Image(systemName: "plus")
        }
        .accessibilityLabel("New issue on GitHub")
      }
    }
  }

  private var stateBar: some View {
    HStack(spacing: 10) {
      Picker("State", selection: $store.stateFilter) {
        ForEach(GitHubIssueStateFilter.allCases) { filter in
          Text(filter.title).tag(filter)
        }
      }
      .pickerStyle(.segmented)
      if let open = store.openCount {
        Text("\(open) open")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize()
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .background(ADEColor.pageBackground.opacity(0.94))
  }

  @ViewBuilder
  private func content(_ onScreen: ListRowsOnScreen) -> some View {
    switch store.phase {
    case .idle, .loading:
      ForEach(0..<6, id: \.self) { _ in
        VStack(alignment: .leading, spacing: 6) {
          ADESkeletonView(height: 12)
          ADESkeletonView(width: 140, height: 10)
        }
        .padding(.vertical, 6)
        .listRowBackground(Color.clear)
      }
    case .noRepo:
      message(
        title: "No GitHub repository",
        detail: "This project's origin is not on GitHub, so it has no GitHub issues."
      )
    case let .failed(error):
      // A failed repository lookup leaves no repo for reload() to use.
      let isGitHubAuth = isGitHubAuthErrorMessage(error)
      ADEEmptyStateView(
        symbol: isGitHubAuth ? "person.badge.key" : "exclamationmark.triangle.fill",
        title: isGitHubAuth ? "Connect GitHub" : "Couldn’t load issues",
        message: error,
        tint: ADEColor.warning,
        centered: true
      ) {
        VStack(spacing: 10) {
          if isGitHubAuth {
            GitHubAuthRecoveryControls(
              showHostCliHintWhenConnected: true,
              onConnected: { await store.start() },
              onRetry: { Task { await store.start() } }
            )
          } else {
            Button("Retry", systemImage: "arrow.clockwise") {
              Task { await store.start() }
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
          }
        }
      }
      .frame(maxWidth: 520)
      .frame(maxWidth: .infinity)
      .padding(.vertical, 24)
      .adeFlatRow(separator: .hidden)
    default:
      let rows = store.visibleIssues
      if rows.isEmpty {
        message(
          title: store.query.isEmpty ? "No \(store.stateFilter == .all ? "" : store.stateFilter.rawValue + " ")issues" : "No matches",
          detail: store.query.isEmpty ? "Nothing to show here." : "No issue title, number or label matches \u{201C}\(store.query)\u{201D}."
        )
      } else {
        // The choice is around the loops, not in the rows: see `ListCell`.
        if let onPickIssue {
          ForEach(rows, id: \.listId) { issue in
            Button {
              onPickIssue(issue)
            } label: {
              GitHubIssueListRow(issue: issue)
            }
            .buttonStyle(.plain)
            .listRowBackground(Color.clear)
            .listPlaceRow(issue.listId, in: onScreen)
          }
        } else {
          ForEach(rows, id: \.listId) { issue in
            NavigationLink(value: GitHubIssuesRoute.issue(issue)) {
              GitHubIssueListRow(issue: issue)
            }
            .listRowBackground(Color.clear)
            .listPlaceRow(issue.listId, in: onScreen)
          }
        }
      }
    }
  }

  private func message(title: String, detail: String) -> some View {
    ADEEmptyStateView(
      symbol: store.query.isEmpty ? "tray" : "magnifyingglass",
      title: title,
      message: detail,
      centered: true
    ) {
      if !store.query.isEmpty {
        Button("Clear search") { store.query = "" }
          .buttonStyle(ADEKitButtonStyle(tone: .accent))
      }
    }
    .frame(maxWidth: 520)
    .frame(maxWidth: .infinity)
    .padding(.vertical, 24)
    .adeFlatRow(separator: .hidden)
  }
}

struct GitHubIssueListRow: View {
  let issue: GitHubIssueRow

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: GitHubIssueBrand.symbol(state: issue.state, reason: issue.stateReason))
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(GitHubIssueBrand.color(state: issue.state, reason: issue.stateReason))
        .padding(.top, 1)
      VStack(alignment: .leading, spacing: 4) {
        issueTitleText(issue.title)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        HStack(spacing: 6) {
          Text(verbatim: "#\(issue.number)")
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.textMuted)
          if let age = githubIssueRelativeAge(issue.updatedAt ?? issue.createdAt) {
            Text("· \(age)").font(.caption).foregroundStyle(ADEColor.textMuted)
          }
          ForEach(issue.labels.prefix(2), id: \.name) { label in
            GitHubIssueLabelPill(label: label)
          }
          if let count = issue.comments, count > 0 {
            Label("\(count)", systemImage: "bubble.left")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.vertical, 4)
    .accessibilityElement(children: .combine)
  }
}

struct GitHubIssueLabelPill: View {
  let label: GitHubIssueLabelDTO

  private var dot: Color {
    guard let hex = label.color, hex.count == 6, let value = Int(hex, radix: 16) else { return ADEColor.textMuted }
    return Color(
      red: Double((value >> 16) & 0xFF) / 255.0,
      green: Double((value >> 8) & 0xFF) / 255.0,
      blue: Double(value & 0xFF) / 255.0
    )
  }

  var body: some View {
    HStack(spacing: 4) {
      Circle().fill(dot).frame(width: 6, height: 6)
      Text(label.name).font(.caption2.weight(.medium)).foregroundStyle(ADEColor.textSecondary).lineLimit(1)
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 2)
    .background(ADEKit.track, in: Capsule())
    .overlay(Capsule().stroke(ADEKit.edge, lineWidth: 0.5))
  }
}

// MARK: - Detail

struct GitHubIssueDetailScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let repo: GitHubRepoRefDTO
  /// Read live: the write-access check can finish after this screen opens.
  @ObservedObject var store: GitHubIssuesPaneStore
  /// The caller read the issue for this screen, so only its comments load.
  private let initialIsFresh: Bool

  @State private var issue: GitHubIssueRow
  @State private var comments: [GitHubIssueCommentDTO]
  @State private var commentsLoaded: Bool
  @State private var commentsFailed = false
  @State private var draft = ""
  @State private var busy = false
  /// Counts the starts and ends of Close and Reopen: an issue read that began
  /// before one of them is older than what it changed.
  @State private var stateWrites = 0
  @State private var errorMessage: String?

  init(repo: GitHubRepoRefDTO, initial: GitHubIssueRow, store: GitHubIssuesPaneStore, initialIsFresh: Bool = false) {
    self.repo = repo
    self.store = store
    self.initialIsFresh = initialIsFresh
    _issue = State(initialValue: initial)
    // An issue opened before shows the comments it had while they load again.
    let known = store.comments(number: initial.number)
    _comments = State(initialValue: known ?? [])
    _commentsLoaded = State(initialValue: known != nil)
  }

  /// What a write-access answer depends on: the phone can move to another computer while this is open.
  private struct WriteAccessInputs: Equatable {
    let machineKey: String?
    let connected: Bool
  }

  private var canWrite: Bool? { store.canWrite }
  private var writable: Bool { canWrite == true }
  private func onChange(_ updated: GitHubIssueRow) { store.replace(updated) }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        header
        if let body = issue.body?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty {
          Text(markdownAttributedString(githubIssueDisplayMarkdown(body)))
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
          Text("No description.")
            .font(.subheadline.italic())
            .foregroundStyle(ADEColor.textMuted)
        }
        propertiesCard
        activity
        if writable { composer } else if canWrite == false { readOnlyNote }
      }
      .padding(16)
      .padding(.bottom, 32)
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
    }
    .scrollContentBackground(.hidden)
    .adeAtmosphericBackground(.sheet)
    .navigationTitle(Text(verbatim: "#\(issue.number)"))
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { toolbar }
    .alert("Couldn\u{2019}t save", isPresented: Binding(
      get: { errorMessage != nil },
      set: { if !$0 { errorMessage = nil } }
    )) {
      if let message = errorMessage, isGitHubAuthErrorMessage(message) {
        Button("Connect GitHub") {
          errorMessage = nil
          Task { @MainActor in
            let github = GitHubAccountConnection.shared
            await github.connect()
            if github.state.isConnected && github.problem == nil {
              await store.start()
              await load()
            } else if let problem = github.problem {
              errorMessage = problem
            }
          }
        }
      }
      Button("OK", role: .cancel) { errorMessage = nil }
    } message: {
      if let message = errorMessage,
         isGitHubAuthErrorMessage(message),
         GitHubAccountConnection.shared.state.isConnected {
        Text("\(message)\n\nIf this computer uses GitHub CLI only, run gh auth login on that computer and retry.")
      } else {
        Text(errorMessage ?? "")
      }
    }
    .task(id: issue.number) { await load(readsIssue: !initialIsFresh) }
    .task(id: WriteAccessInputs(
      machineKey: syncService.focusedMachineKey,
      connected: syncService.connectionState == .connected
    )) { await store.ensureWriteAccess() }
  }

  @ToolbarContentBuilder
  private var toolbar: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      ADEMenu {
        if writable {
          if issue.isOpen {
            Button {
              Task { await setState(closed: true, reason: "completed") }
            } label: { Label("Close as completed", systemImage: "checkmark.circle") }
            Button {
              Task { await setState(closed: true, reason: "not_planned") }
            } label: { Label("Close as not planned", systemImage: "nosign") }
          } else {
            Button {
              Task { await setState(closed: false, reason: "reopened") }
            } label: { Label("Reopen", systemImage: "arrow.uturn.backward.circle") }
          }
          Divider()
        }
        if let url = issue.htmlUrl.flatMap(URL.init(string:)) {
          Link(destination: url) { Label("Open on GitHub", systemImage: "arrow.up.forward.square") }
          ShareLink(item: url) { Label("Share link", systemImage: "square.and.arrow.up") }
        }
        Button {
          UIPasteboard.general.string = "\(repo.label)#\(issue.number)"
        } label: { Label("Copy reference", systemImage: "number") }
      } label: {
        if busy {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: "ellipsis.circle")
        }
      }
      .disabled(busy)
      .accessibilityLabel("Issue actions")
    }
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 10) {
      issueTitleText(issue.title)
        .font(.title3.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
      HStack(spacing: 6) {
        Image(systemName: GitHubIssueBrand.symbol(state: issue.state, reason: issue.stateReason))
        Text(GitHubIssueBrand.label(state: issue.state, reason: issue.stateReason))
      }
      .font(.caption.weight(.semibold))
      .foregroundStyle(GitHubIssueBrand.color(state: issue.state, reason: issue.stateReason))
      .padding(.horizontal, 9)
      .padding(.vertical, 4)
      .background(GitHubIssueBrand.color(state: issue.state, reason: issue.stateReason).opacity(0.14), in: Capsule())
    }
  }

  private var propertiesCard: some View {
    VStack(spacing: 0) {
      LinearPropertyRow(label: "Assignees", value: issue.assignees.isEmpty ? "No one" : issue.assignees.map(\.login).joined(separator: ", "))
      LinearPropertyRow(label: "Labels", value: issue.labels.isEmpty ? "None" : issue.labels.map(\.name).joined(separator: ", "))
      LinearPropertyRow(label: "Milestone", value: issue.milestone?.title ?? "None")
      LinearPropertyRow(label: "Author", value: issue.user?.login ?? "Unknown")
      if let created = linearFormatDate(issue.createdAt) {
        LinearPropertyRow(label: "Created", value: created)
      }
      LinearPropertyRow(label: "Repository", value: repo.label)
    }
    .adeKitCard(padding: 16)
  }

  @ViewBuilder
  private var activity: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("Comments")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
      if !commentsLoaded {
        ADESkeletonView(height: 12)
        ADESkeletonView(width: 200, height: 12)
      } else if commentsFailed {
        Text("Couldn\u{2019}t load comments.").font(.caption).foregroundStyle(ADEColor.textMuted)
      } else if comments.isEmpty {
        Text("No comments yet.").font(.caption).foregroundStyle(ADEColor.textMuted)
      } else {
        ForEach(comments) { comment in
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              Text(comment.user?.login ?? "Someone")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.textSecondary)
              if let date = linearFormatDate(comment.createdAt) {
                Text(date).font(.caption2).foregroundStyle(ADEColor.textMuted)
              }
            }
            Text(markdownAttributedString(githubIssueDisplayMarkdown(comment.body)))
              .font(.caption)
              .foregroundStyle(ADEColor.textPrimary)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .adeKitCard(padding: 11)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var composer: some View {
    VStack(alignment: .trailing, spacing: 8) {
      TextField("Leave a comment\u{2026}", text: $draft, axis: .vertical)
        .lineLimit(2...8)
        .font(.subheadline)
        .padding(10)
        .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(ADEKit.edge, lineWidth: 0.5))
      Button {
        Task { await postComment() }
      } label: {
        Text("Comment").font(.subheadline.weight(.semibold))
      }
      .buttonStyle(.borderedProminent)
      .tint(ADEColor.accent)
      .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
  }

  private var readOnlyNote: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Connect \(Brand.name) for GitHub to comment on or update issues from this device.")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      GitHubAuthRecoveryControls(
        showHostCliHintWhenConnected: true,
        onConnected: {
          await store.start()
          await load()
        },
        onRetry: {
          Task {
            await store.start()
            await load()
          }
        }
      )
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: nil)
  }

  // MARK: Actions

  private func load(readsIssue: Bool = true) async {
    let number = issue.number
    async let issueRead: Void = readIssue(number, needed: readsIssue)
    do {
      let read = try await syncService.fetchGitHubIssueComments(repo, number: number)
      if comments != read { comments = read }
      store.remember(comments: read, number: number)
      commentsFailed = false
    } catch {
      // Comments of an earlier read stay.
      commentsFailed = !commentsLoaded || commentsFailed
    }
    commentsLoaded = true
    await issueRead
  }

  /// Shows the issue when its own read answers: the comments can take longer.
  private func readIssue(_ number: Int, needed: Bool) async {
    guard needed else { return }
    let writes = stateWrites
    guard let fresh = try? await syncService.fetchGitHubIssue(repo, number: number),
          writes == stateWrites else { return }
    issue = fresh
    onChange(fresh)
  }

  private func setState(closed: Bool, reason: String) async {
    busy = true
    stateWrites += 1
    defer {
      busy = false
      stateWrites += 1
    }
    do {
      try store.requireWriteAccess()
      let updated = try await syncService.updateGitHubIssue(
        repo,
        number: issue.number,
        patch: ["state": closed ? "closed" : "open", "state_reason": reason]
      )
      issue = updated
      onChange(updated)
      ADEHaptics.success()
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func postComment() async {
    let body = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty else { return }
    busy = true
    defer { busy = false }
    do {
      try store.requireWriteAccess()
      let comment = try await syncService.commentOnGitHubIssue(repo, number: issue.number, body: body)
      comments.append(comment)
      store.remember(comments: comments, number: issue.number)
      draft = ""
      ADEHaptics.success()
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}
