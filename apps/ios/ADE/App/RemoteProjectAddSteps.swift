import SwiftUI

// The steps of Add project (`RemoteProjectAddSheet`): the 2-door cards, the
// choice cards, the folder browser, the create and clone forms, the GitHub
// list, and their shared styles. Each step runs on the computer the sheet
// passes as `machineKey`.

enum RemoteProjectChoiceIcon {
  case system(String)
  case asset(String)
}

private struct EmptyGitHubRepositories: View {
  let search: String

  var body: some View {
    if search.isEmpty {
      InlineProjectNotice(message: "No repositories on that GitHub sign-in.", tone: .muted)
      Link("Choose repos on GitHub", destination: adeGitHubAppInstallURL)
        .buttonStyle(ProjectSecondaryButtonStyle())
    } else {
      InlineProjectNotice(message: "No repository matches \"\(search)\".", tone: .muted)
    }
  }
}

/// Shared repository row with owner avatar, repo name, branch, trailing
/// lock/globe visibility mark, and action trailing accessory.
private struct GitHubRepositoryRow<Trailing: View>: View {
  let owner: String
  let fullName: String
  let defaultBranch: String?
  let isPrivate: Bool
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    HStack(spacing: 12) {
      PrAvatar(login: owner, size: 28)
      VStack(alignment: .leading, spacing: 2) {
        Text(fullName)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        if let defaultBranch, !defaultBranch.isEmpty {
          Text(defaultBranch)
            .font(.system(.caption, design: .monospaced))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      Image(systemName: isPrivate ? "lock.fill" : "globe")
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityLabel(isPrivate ? "Private" : "Public")
      trailing()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
    .contentShape(Rectangle())
  }
}

/// The repositories one computer can list through its GitHub sign-in. A pick
/// adds the repository to the ADE account; copies come after.
struct ProjectGitHubRepoPicker: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var accountGitHub = GitHubAccountConnection.shared
  private var syncService: SyncService { syncPublishes.service }

  let machineKey: String?
  let computerName: String
  let isSubmitting: Bool
  let onPick: (MobileGitHubRepoSummary) -> Void
  /// The account's GitHub sign-in finished here: the sheet moves to the
  /// account's own list, which this computer's list cannot show.
  var onAccountConnected: (() -> Void)?
  /// Opens the clone form, for a repository the list does not hold (a
  /// public one, or a computer with no GitHub sign-in).
  let onCloneURL: () -> Void

  @State private var repos: [MobileGitHubRepoSummary] = []
  @State private var search = ""
  @State private var loading = true
  /// The newest read: a late answer from an older one changes nothing.
  @State private var requestId = 0
  @State private var errorMessage: String?
  @State private var pickedId: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("The list comes from the GitHub sign-in on \(computerName).")
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
      if accountGitHub.state == .notConnected {
        // The account's own sign-in lists repositories with no computer.
        ADESettingsNotice(
          message: "Connect GitHub to your \(Brand.name) account to list your repositories from this phone.",
          tone: .neutral,
          actionTitle: accountGitHub.connecting ? "Connecting..." : "Connect GitHub",
          action: {
            Task {
              await accountGitHub.connect()
              if accountGitHub.state.isConnected { onAccountConnected?() }
            }
          }
        )
        GitHubSignInInsteadButton { onAccountConnected?() }
      }
      if loading && repos.isEmpty {
        ProgressView("Loading repositories...")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      if let errorMessage {
        InlineProjectNotice(message: errorMessage, tone: .danger)
      }
      if !loading && errorMessage == nil && repos.isEmpty {
        EmptyGitHubRepositories(search: search)
      }
      if !repos.isEmpty {
        ADESettingsRows {
          ForEach(repos) { repo in
            Button {
              guard !isSubmitting else { return }
              pickedId = repo.id
              onPick(repo)
            } label: {
              GitHubRepositoryRow(
                owner: repo.owner,
                fullName: repo.fullName,
                defaultBranch: repo.defaultBranch,
                isPrivate: repo.isPrivate
              ) {
                if isSubmitting && pickedId == repo.id {
                  ProgressView().controlSize(.small)
                } else {
                  Image(systemName: "plus.circle")
                    .foregroundStyle(ADEColor.accent)
                }
              }
            }
            .buttonStyle(ADEKitRowButtonStyle())
            .disabled(isSubmitting)
          }
        }
      }
      Button("Clone from a URL", action: onCloneURL)
        .buttonStyle(ProjectSecondaryButtonStyle())
        .disabled(isSubmitting)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
    .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "owner/repo")
    // A new search, or repositories picked on GitHub (an App install or
    // update), reads the list again.
    .task(id: "\(search)#\(accountGitHub.installationsRevision)") {
      // A pause while typing, so one search sends one request.
      if !search.isEmpty {
        try? await Task.sleep(nanoseconds: 300_000_000)
        guard !Task.isCancelled else { return }
      }
      await load()
    }
  }

  private func load() async {
    let query = search
    requestId += 1
    let request = requestId
    loading = true
    errorMessage = nil
    // Only the newest read ends the spinner or shows an error: a new search
    // or a new install reads again, and an older answer arriving late is dropped.
    defer { if request == requestId { loading = false } }
    do {
      let next = try await syncService.listMachineGitHubRepos(search: query, onMachine: machineKey)
      // A newer search may still be in its typing pause (no new request yet): its text wins too.
      guard request == requestId, query == search, !Task.isCancelled else { return }
      repos = next
    } catch {
      guard request == requestId, query == search, !Task.isCancelled, !(error is CancellationError) else { return }
      errorMessage = SyncUserFacingError.message(for: error)
    }
  }
}

/// The repositories of the ADE account's GitHub sign-in, read straight from
/// GitHub on this phone (spec 3.10): no computer is needed to add one. The
/// list is read once (ETag'd) and searched here.
struct ProjectAccountGitHubRepoPicker: View {
  let isSubmitting: Bool
  let onPick: (MobileGitHubRepoSummary) -> Void
  let onCloneURL: (() -> Void)?

  @ObservedObject private var connection = GitHubAccountConnection.shared
  @State private var repos: [GitHubDirectRepository] = []
  @State private var search = ""
  @State private var loaded = false
  @State private var error: GitHubDirectError?
  @State private var pickedId: String?
  /// The GitHub sign-in the list belongs to.
  @State private var listedFor: String?
  /// A public repository added by its address: no GitHub sign-in needed.
  @State private var address = ""
  /// The typed address is being checked on GitHub before it is saved.
  @State private var checkingAddress = false
  /// GitHub said DAEX can't reach the typed address: its state card, with the one-tap fix.
  @State private var addressError: GitHubDirectError?

  private var shown: [GitHubDirectRepository] {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return repos }
    return repos.filter { $0.fullName.lowercased().contains(query) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let error, let copy = githubDirectStateCopy(error, githubLogin: connection.state.login) {
        GitHubStateCard(copy: error.kind == .notConnected && error.reason != "signed_out" && error.reason != "unsupported"
          ? GitHubDirectStateCopy(
            title: copy.title,
            body: "Connect GitHub to list your repositories here, or add a public one by its address below.",
            primary: copy.primary,
            secondary: copy.secondary
          )
          : copy)
      } else {
        Text(connection.state.login.map { "The list comes from @\($0) on GitHub." } ?? "The list comes from your GitHub sign-in.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
        if !loaded {
          ProgressView("Loading repositories...")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        } else if shown.isEmpty {
          EmptyGitHubRepositories(search: search)
        }
        if !shown.isEmpty {
          ADESettingsRows {
            ForEach(shown) { repo in
              Button {
                guard !isSubmitting else { return }
                pickedId = repo.id
                onPick(Self.summary(repo))
              } label: {
                GitHubRepositoryRow(
                  owner: repo.owner,
                  fullName: repo.fullName,
                  defaultBranch: repo.defaultBranch,
                  isPrivate: repo.isPrivate
                ) {
                  if isSubmitting && pickedId == repo.id {
                    ProgressView().controlSize(.small)
                  } else {
                    Image(systemName: "plus.circle")
                      .foregroundStyle(ADEColor.accent)
                  }
                }
              }
              .buttonStyle(ADEKitRowButtonStyle())
              .disabled(isSubmitting)
            }
          }
        }
      }
      if onCloneURL == nil {
        // No computer to clone a URL on: the account keeps the address, and the first chat clones it on ADE Cloud.
        ProjectField(label: "Or add by address") {
          TextField("owner/repo or a github.com link", text: $address)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            .submitLabel(.done)
            .onSubmit(addAddress)
            .onChange(of: address) { _, _ in addressError = nil }
        }
        if let addressError {
          if let copy = githubDirectStateCopy(addressError, githubLogin: connection.state.login) {
            GitHubStateCard(copy: copy)
          } else {
            InlineProjectNotice(message: "No repository at that address on GitHub.", tone: .muted)
          }
        }
        Button {
          addAddress()
        } label: {
          if checkingAddress || (isSubmitting && pickedId == "address") {
            ProgressView().controlSize(.small)
          } else {
            Text("Add")
          }
        }
        .buttonStyle(ProjectSecondaryButtonStyle())
        .disabled(isSubmitting || checkingAddress || Self.repoOfAddress(address) == nil)
        .frame(maxWidth: .infinity, alignment: .trailing)
      }
      if let onCloneURL {
        Button("Clone from a URL", action: onCloneURL)
          .buttonStyle(ProjectSecondaryButtonStyle())
          .disabled(isSubmitting)
          .frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
    .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "owner/repo")
    // A new sign-in or an App install reads the list again.
    .task(id: "\(connection.state.login ?? "")#\(connection.installationsRevision)") { await load() }
  }

  private func load() async {
    // Another GitHub sign-in: the old list is not theirs, so nobody picks from it.
    let login = connection.state.login
    if listedFor != login {
      listedFor = login
      repos = []
      loaded = false
      error = nil
      pickedId = nil
    }
    let revision = connection.installationsRevision
    let answer = await GitHubDirectClient.shared.listRepositories()
    // A newer sign-in or App install started its own read: this one is old.
    guard !Task.isCancelled, connection.state.login == login, connection.installationsRevision == revision else { return }
    switch answer {
    case .success(let next):
      repos = next
      error = nil
    case .failure(let failure):
      error = failure
    }
    loaded = true
  }

  private func addAddress() {
    guard !isSubmitting, !checkingAddress, let repo = Self.repoOfAddress(address) else { return }
    addressError = nil
    // No GitHub connection: a public address is kept as typed, and the first chat clones it.
    guard connection.state.isConnected, let ref = GitHubDirectRepoRef(owner: repo.owner, name: repo.name) else {
      pickAddress(owner: repo.owner, name: repo.name, isPrivate: false, defaultBranch: nil)
      return
    }
    checkingAddress = true
    Task { @MainActor in
      let answer = await GitHubDirectClient.shared.lookUpRepository(ref)
      checkingAddress = false
      // The person typed another address meanwhile: this answer is old.
      guard Self.repoOfAddress(address).map({ $0.owner == repo.owner && $0.name == repo.name }) == true else { return }
      switch answer {
      case .success(let found):
        pickAddress(owner: found.owner, name: found.name, isPrivate: found.isPrivate, defaultBranch: found.defaultBranch)
      case .failure(let failure) where githubDirectIsPersonState(failure.kind) || failure.kind == .notFound:
        // DAEX couldn't clone it: say why, with the one-tap fix, instead of saving it.
        addressError = failure
      case .failure:
        // GitHub didn't answer (rate limit, outage): keep the address as typed.
        pickAddress(owner: repo.owner, name: repo.name, isPrivate: false, defaultBranch: nil)
      }
    }
  }

  private func pickAddress(owner: String, name: String, isPrivate: Bool, defaultBranch: String?) {
    pickedId = "address"
    onPick(MobileGitHubRepoSummary(
      owner: owner,
      name: name,
      fullName: "\(owner)/\(name)",
      isPrivate: isPrivate,
      pushedAt: nil,
      defaultBranch: defaultBranch ?? "",
      htmlUrl: "https://github.com/\(owner)/\(name)",
      cloneUrl: "https://github.com/\(owner)/\(name).git",
      sshUrl: "git@github.com:\(owner)/\(name).git"
    ))
  }

  /// `owner/repo`, `github.com/owner/repo`, an https link or a `.git` address; nil for anything else.
  static func repoOfAddress(_ text: String) -> (owner: String, name: String)? {
    var rest = text.trimmingCharacters(in: .whitespacesAndNewlines)
    for prefix in ["https://", "http://"] where rest.lowercased().hasPrefix(prefix) { rest = String(rest.dropFirst(prefix.count)) }
    if rest.lowercased().hasPrefix("www.") { rest = String(rest.dropFirst(4)) }
    if rest.lowercased().hasPrefix("github.com/") { rest = String(rest.dropFirst("github.com/".count)) }
    if rest.lowercased().hasPrefix("git@github.com:") { rest = String(rest.dropFirst("git@github.com:".count)) }
    if rest.hasSuffix("/") { rest.removeLast() }
    if rest.lowercased().hasSuffix(".git") { rest = String(rest.dropLast(4)) }
    let parts = rest.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
    let owner = String(parts[0]), name = String(parts[1])
    guard !owner.isEmpty, !name.isEmpty, owner.unicodeScalars.allSatisfy(allowed.contains), name.unicodeScalars.allSatisfy(allowed.contains) else { return nil }
    return (owner, name)
  }

  static func summary(_ repo: GitHubDirectRepository) -> MobileGitHubRepoSummary {
    MobileGitHubRepoSummary(
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      isPrivate: repo.isPrivate,
      pushedAt: repo.pushedAt,
      defaultBranch: repo.defaultBranch ?? "",
      htmlUrl: "https://github.com/\(repo.owner)/\(repo.name)",
      cloneUrl: "https://github.com/\(repo.owner)/\(repo.name).git",
      sshUrl: "git@github.com:\(repo.owner)/\(repo.name).git"
    )
  }
}

/// Signature 2-door landing card: >=132pt tall, 22pt continuous radius,
/// Liquid Glass on iOS 26+, regularMaterial fallback, solid fill under Reduce
/// Transparency.
struct RemoteProjectDoorCard: View {
  let icon: RemoteProjectChoiceIcon
  let title: String
  let subtitle: String
  var enabled = true
  let action: () -> Void

  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  var body: some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .top) {
          iconView
          Spacer(minLength: 8)
          if enabled {
            ADESettingsChevron()
              .padding(.top, 4)
          }
        }
        Spacer(minLength: 0)
        VStack(alignment: .leading, spacing: 4) {
          Text(title)
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
          Text(subtitle)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(18)
      .frame(maxWidth: .infinity, minHeight: 132, alignment: .topLeading)
      .modifier(DoorCardSurfaceModifier(reduceTransparency: reduceTransparency))
      .opacity(enabled ? 1 : 0.55)
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(!enabled)
    .accessibilityLabel("\(title), \(subtitle)")
  }

  @ViewBuilder
  private var iconView: some View {
    switch icon {
    case .system(let symbol):
      Image(systemName: symbol)
        .font(.title3.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
        .frame(width: 44, height: 44)
        .modifier(ProjectIconWell(tint: ADEColor.accent, radius: 12))
    case .asset(let name):
      Image(name)
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .frame(width: 22, height: 22)
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 44, height: 44)
        .modifier(ProjectIconWell(tint: ADEColor.textPrimary, radius: 12))
    }
  }
}

private struct DoorCardSurfaceModifier: ViewModifier {
  let reduceTransparency: Bool

  @ViewBuilder
  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
    if reduceTransparency {
      content
        .background(ADEColor.cardBackground, in: shape)
        .clipShape(shape)
        .overlay(ADEKitRim(shape: shape))
    } else if #available(iOS 26, *) {
      content
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22))
        .overlay(ADEKitRim(shape: shape))
    } else {
      content
        .background(.regularMaterial, in: shape)
        .clipShape(shape)
        .overlay(ADEKitRim(shape: shape))
    }
  }
}

/// The tinted square behind a card's icon: soft shading and one hairline edge.
private struct ProjectIconWell: ViewModifier {
  let tint: Color
  let radius: CGFloat
  @Environment(\.pixelLength) private var pixel

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    content
      .background(
        LinearGradient(colors: [tint.opacity(0.18), tint.opacity(0.09)], startPoint: .top, endPoint: .bottom),
        in: shape
      )
      .overlay(shape.strokeBorder(tint.opacity(0.22), lineWidth: pixel))
  }
}

struct RemoteProjectChoiceCard: View {
  let icon: RemoteProjectChoiceIcon
  let title: String
  let subtitle: String
  var enabled = true
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 14) {
        iconView
          .frame(width: 40, height: 40)
          .modifier(ProjectIconWell(tint: wellTint, radius: 10))
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(subtitle)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        if enabled { ADESettingsChevron() }
      }
      .opacity(enabled ? 1 : 0.55)
      .adeKitCard()
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(!enabled)
    .accessibilityLabel("\(title), \(subtitle)")
  }

  /// A brand mark keeps a neutral well; a symbol takes the accent.
  private var wellTint: Color {
    if case .asset = icon { return ADEColor.textPrimary }
    return ADEColor.accent
  }

  @ViewBuilder
  private var iconView: some View {
    switch icon {
    case .system(let symbol):
      Image(systemName: symbol)
        .font(.body.weight(.medium))
        .foregroundStyle(ADEColor.accent)
    case .asset(let name):
      Image(name)
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .frame(width: 20, height: 20)
        .foregroundStyle(ADEColor.textPrimary)
    }
  }
}

enum RemoteProjectDirectoryBrowserMode {
  case open
  case parent
}

struct RemoteProjectDirectoryBrowser: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let mode: RemoteProjectDirectoryBrowserMode
  /// The computer to browse (`onMachine`); nil = the primary.
  var machineKey: String? = nil
  @Binding var path: String
  var isSubmitting: Bool = false
  let onCancel: () -> Void
  let onChoose: (String) -> Void

  @State private var result: MobileProjectBrowseResult?
  @State private var selectedPath: String?
  @State private var loading = false
  @State private var errorMessage: String?

  private var targetPath: String? {
    switch mode {
    case .open:
      return selectedPath ?? result?.openableProjectRoot
    case .parent:
      return result?.exactDirectoryPath ?? result?.directoryPath
    }
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 12) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .foregroundStyle(ADEColor.textMuted)
          TextField("~/Projects", text: $path)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.system(.callout, design: .monospaced))
            .foregroundStyle(ADEColor.textPrimary)
            .submitLabel(.go)
            .onChange(of: path) { _, _ in
              clearBrowseState()
            }
            .onSubmit {
              Task { await load() }
            }
          if loading {
            ProgressView()
              .controlSize(.small)
          }
        }
        .padding(12)
        .background(ADEColor.cardBackground.opacity(0.72), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .stroke(ADEColor.border.opacity(0.75), lineWidth: 1)
        )

        if let parentPath = result?.parentPath {
          DirectoryBrowserRow(
            name: "Go up",
            path: parentPath,
            isGitRepo: false,
            selected: false,
            symbol: "arrow.up"
          ) {
            path = parentPath
          }
        }

        LazyVStack(spacing: 8) {
          ForEach(result?.entries ?? []) { entry in
            DirectoryBrowserRow(
              name: entry.name,
              path: entry.fullPath,
              isGitRepo: entry.isGitRepo,
              selected: selectedPath == entry.fullPath,
              symbol: entry.isGitRepo ? "arrow.triangle.branch" : "folder"
            ) {
              if mode == .open && entry.isGitRepo {
                selectedPath = entry.fullPath
              } else {
                path = entry.fullPath
              }
            }
          }
        }

        if let errorMessage {
          InlineProjectNotice(message: errorMessage, tone: .danger)
        }
      }
      .padding(20)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity)
    }
    .safeAreaInset(edge: .bottom) {
      ProjectPinnedCTABar {
        VStack(spacing: 8) {
          if let targetPath {
            Text(targetPath)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          Button {
            if let targetPath {
              onChoose(targetPath)
            }
          } label: {
            if isSubmitting {
              ProgressView()
                .tint(.white)
            } else {
              Text(mode == .open ? "Open project" : "Use this folder")
            }
          }
          .buttonStyle(ProjectPinnedPrimaryButtonStyle())
          .disabled(targetPath == nil || loading || isSubmitting)
        }
      }
    }
    .task(id: path) {
      try? await Task.sleep(nanoseconds: 250_000_000)
      guard !Task.isCancelled else { return }
      await load()
    }
  }

  private func load() async {
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    loading = true
    errorMessage = nil
    defer { loading = false }
    do {
      let nextResult = try await syncService.browseMachineProjectDirectories(partialPath: trimmed, onMachine: machineKey)
      guard path.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed else { return }
      result = nextResult
      if mode == .open {
        selectedPath = result?.openableProjectRoot
      }
    } catch {
      guard path.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed else { return }
      errorMessage = SyncUserFacingError.message(for: error)
    }
  }

  private func clearBrowseState() {
    result = nil
    selectedPath = nil
    errorMessage = nil
  }
}

private struct DirectoryBrowserRow: View {
  let name: String
  let path: String
  let isGitRepo: Bool
  let selected: Bool
  let symbol: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(isGitRepo ? ADEColor.accent : ADEColor.textSecondary)
          .frame(width: 32, height: 32)
          .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        VStack(alignment: .leading, spacing: 3) {
          Text(name)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(path)
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        Spacer(minLength: 8)
        if isGitRepo {
          ADEKitTag(text: "Git", tone: .accent, keepsCase: true)
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        selected ? ADEColor.accent.opacity(0.12) : ADEColor.cardBackground.opacity(0.62),
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .stroke(selected ? ADEColor.accent.opacity(0.70) : ADEColor.border.opacity(0.70), lineWidth: 1)
      )
    }
    .buttonStyle(.plain)
  }
}

/// The GitHub repository name of a new project. The rules match the desktop's
/// `repoSlugFromProjectName`.
/// A GitHub user or organization name, by the account server's rule for a
/// publish: letters, numbers and single hyphens inside, 39 at most.
enum GitHubOwnerName {
  static let problem = "Enter a GitHub user or organization: letters, numbers and single hyphens, up to 39 characters."

  static func isValid(_ owner: String) -> Bool {
    owner.range(of: #"^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}\z"#, options: .regularExpression) != nil
  }
}

/// A project's own name, by the account server's rule for a private project.
enum ProjectName {
  static let limit = 100

  /// What is wrong with a typed name; nil for a good or an empty one.
  static func problem(_ name: String) -> String? {
    let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if name.utf16.count > limit { return "Use \(limit) characters or fewer in the project name." }
    if name.hasPrefix(".") { return "A project name can't start with a dot." }
    let hidden = name.unicodeScalars.contains { [Unicode.GeneralCategory.control, .format].contains($0.properties.generalCategory) }
    if hidden || name.contains("/") || name.contains("\\") {
      return "A project name can't have slashes or hidden characters."
    }
    return nil
  }

  static func isValid(_ name: String) -> Bool {
    !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && problem(name) == nil
  }
}

enum ProjectRepositoryName {
  static func slug(from projectName: String) -> String {
    let slug = projectName
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .replacingOccurrences(of: "[^a-z0-9._-]+", with: "-", options: .regularExpression)
      .replacingOccurrences(of: "^[.-]+|[.-]+$", with: "", options: .regularExpression)
      .replacingOccurrences(of: "-{2,}", with: "-", options: .regularExpression)
    return String(slug.prefix(100)).replacingOccurrences(of: "[.-]+$", with: "", options: .regularExpression)
  }

  /// A typed name wins; an empty one follows the project name.
  static func effective(custom: String?, projectName: String) -> String {
    let typed = custom?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return typed.isEmpty ? slug(from: projectName) : typed
  }

  static func isValid(_ name: String) -> Bool {
    name.count <= 100
      && !name.hasPrefix(".")
      && !name.contains("..")
      && !name.lowercased().hasSuffix(".git")
      && name.range(of: #"^[A-Za-z0-9_.-]+\z"#, options: .regularExpression) != nil
  }
}

struct RemoteProjectCreateForm: View {
  @Binding var name: String
  @Binding var parentDir: String
  /// "Publish to GitHub": nil hides the destination picker (the phone is not
  /// signed in to an ADE account, so the project stays on the computer anyway).
  var publish: Binding<Bool>? = nil
  let connected: Bool
  @Binding var owner: String
  /// nil follows the project name.
  @Binding var customRepository: String?
  @Binding var repositoryDescription: String
  @Binding var isPrivate: Bool
  /// Actual visibility if this owner/name was already created on GitHub before a retry.
  var createdRepositoryVisibility: Bool? = nil
  let onConnect: () -> Void
  let isSubmitting: Bool
  var showFooterButtons: Bool = true
  let onChooseParent: () -> Void
  let onCancel: () -> Void
  let onCreate: () -> Void

  private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedOwner: String { owner.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var repositoryName: String {
    ProjectRepositoryName.effective(custom: customRepository, projectName: name)
  }
  private var canCreate: Bool {
    ProjectName.isValid(name)
      && (publish != nil || !parentDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      && (publish?.wrappedValue != true || connected && GitHubOwnerName.isValid(trimmedOwner) && ProjectRepositoryName.isValid(repositoryName))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      ProjectField(label: "Project name") {
        TextField("my-project", text: $name)
          .font(.body)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .disabled(isSubmitting)
      }
      if let problem = ProjectName.problem(name) {
        InlineProjectNotice(message: problem, tone: .danger)
      }

      if publish == nil {
        ProjectField(label: "Folder") {
          HStack(spacing: 8) {
            TextField("/Users/admin/Projects", text: $parentDir)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .font(.system(.callout, design: .monospaced))
            Button(action: onChooseParent) {
              Image(systemName: "folder")
            }
            .buttonStyle(ProjectIconButtonStyle())
          }
          .disabled(isSubmitting)
        }
        if !parentDir.isEmpty && !trimmedName.isEmpty {
          InlineProjectNotice(message: projectJoinPath(parentDir, trimmedName), tone: .muted)
        }
      }

      if let publish {
        destinationSection(publish)
      }

      if showFooterButtons {
        Button(publish?.wrappedValue == true ? "Create and publish" : "Create project", action: onCreate)
          .buttonStyle(ProjectPinnedPrimaryButtonStyle())
          .disabled(!canCreate || isSubmitting)
      }
    }
  }

  /// One card: the switch, then the repository's owner, visibility and address.
  private func destinationSection(_ publish: Binding<Bool>) -> some View {
    let shape = RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
    return ADESettingsRows {
      Toggle(isOn: publish) {
        HStack(spacing: 12) {
          ADEProviderMark(assetName: "ProviderGitHub", size: 22)
          VStack(alignment: .leading, spacing: 2) {
            Text("Publish to GitHub")
              .font(.body.weight(.medium))
              .foregroundStyle(ADEColor.textPrimary)
            Text(
              publish.wrappedValue
                ? "Creates a repository right away."
                : "Syncs privately across your \(Brand.name) devices. Publish to GitHub anytime."
            )
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          }
        }
      }
      .tint(ADEColor.accent)
      .disabled(isSubmitting)
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 13)

      if publish.wrappedValue {
        if connected {
          ProjectRepositoryRows(
            projectName: name,
            owner: $owner,
            customRepository: $customRepository,
            repositoryDescription: $repositoryDescription,
            isPrivate: $isPrivate,
            createdRepositoryVisibility: createdRepositoryVisibility,
            isSubmitting: isSubmitting
          )
        } else {
          ADESettingsRow(
            title: "Connect GitHub",
            hint: "Sign in to choose an owner and create the repository."
          ) {
            Button("Connect", action: onConnect)
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(isSubmitting)
          }
        }
      }
    }
    .overlay {
      // A quiet accent wash while the switch is on.
      shape
        .fill(LinearGradient(
          colors: [ADEColor.accent.opacity(0.10), ADEColor.accent.opacity(0.02)],
          startPoint: .top,
          endPoint: .bottom
        ))
        .opacity(publish.wrappedValue ? 1 : 0)
        .animation(.easeOut(duration: 0.22), value: publish.wrappedValue)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
  }
}

/// The GitHub repository a project gets: owner, name, description, who can see
/// it, and its address as the person types. New project and Publish to GitHub
/// show the same rows, inside an `ADESettingsRows` card.
struct ProjectRepositoryRows: View {
  /// GitHub's own limit.
  static let descriptionLimit = 350

  let projectName: String
  @Binding var owner: String
  /// nil follows the project name.
  @Binding var customRepository: String?
  @Binding var repositoryDescription: String
  @Binding var isPrivate: Bool
  /// Actual visibility if this owner/name was already created on GitHub before a retry.
  var createdRepositoryVisibility: Bool? = nil
  /// Why Public can't be picked here. The row then stays on Private.
  var publicUnavailableNote: String? = nil
  let isSubmitting: Bool

  @FocusState private var repositoryFocused: Bool

  private var trimmedOwner: String { owner.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var hasProjectName: Bool { !projectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  private var repositoryName: String {
    ProjectRepositoryName.effective(custom: customRepository, projectName: projectName)
  }
  private var repositoryAddress: String {
    "github.com/\(trimmedOwner)/\(repositoryName.isEmpty ? "my-project" : repositoryName)"
  }
  /// Shows the followed name until the person types another one.
  private var repositoryText: Binding<String> {
    Binding(
      get: { customRepository ?? ProjectRepositoryName.slug(from: projectName) },
      set: { typed in
        let next = typed.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression)
        // SwiftUI writes the shown value back on focus; that is not an edit.
        guard next != customRepository ?? ProjectRepositoryName.slug(from: projectName) else { return }
        customRepository = next
      }
    )
  }

  var body: some View {
    ADESettingsRow(title: "Owner", sizesControlFirst: false) {
      HStack(spacing: 8) {
        PrAvatar(login: trimmedOwner, size: 22)
        // An empty prompt once filled: a prompt would hold the field at its own width.
        TextField(owner.isEmpty ? "GitHub owner" : "", text: $owner)
          .accessibilityLabel("GitHub owner")
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          // Sits beside its avatar at the row's end; a very long owner scrolls.
          .fixedSize(horizontal: owner.count < 24, vertical: false)
      }
      .disabled(isSubmitting)
    }
    ADESettingsRow(title: "Repository", sizesControlFirst: false) {
      TextField("my-project", text: repositoryText)
        .accessibilityLabel("Repository name")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.trailing)
        .focused($repositoryFocused)
        .onChange(of: repositoryFocused) { _, focused in
          // A cleared name follows the project name again.
          if !focused, customRepository?.isEmpty == true { customRepository = nil }
        }
        .disabled(isSubmitting)
    }
    ADESettingsRow(title: "Description", sizesControlFirst: false) {
      TextField("Optional", text: Binding(
        get: { repositoryDescription },
        set: { repositoryDescription = String($0.prefix(Self.descriptionLimit)) }
      ))
        .accessibilityLabel("Description, optional")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.trailing)
        .disabled(isSubmitting)
    }
    VStack(alignment: .leading, spacing: 0) {
      ADESettingsRow(title: "Visibility") {
        Picker("Visibility", selection: $isPrivate) {
          Text("Private").tag(true)
          Text("Public").tag(false)
            .selectionDisabled(publicUnavailableNote != nil)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(maxWidth: 176)
        .disabled(isSubmitting)
      }
      if let publicUnavailableNote {
        Text(publicUnavailableNote)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, ADEKit.inset)
          .padding(.bottom, 12)
      }
    }
    if let createdVisibility = createdRepositoryVisibility {
      let actualLabel = createdVisibility ? "private" : "public"
      let message = createdVisibility == isPrivate
        ? "Already created on GitHub as \(actualLabel). Tap Create to finish adding it."
        : "Already created on GitHub as \(actualLabel). Switch back to \(actualLabel) to finish adding it, or pick a new name."
      InlineProjectNotice(message: message, tone: createdVisibility == isPrivate ? .muted : .danger)
        .padding(12)
    } else if hasProjectName && !ProjectRepositoryName.isValid(repositoryName) {
      InlineProjectNotice(
        message: "Use up to 100 letters, numbers, hyphens, underscores and dots in the repository name.",
        tone: .danger
      )
      .padding(12)
    } else if !trimmedOwner.isEmpty && !GitHubOwnerName.isValid(trimmedOwner) {
      InlineProjectNotice(message: GitHubOwnerName.problem, tone: .danger)
        .padding(12)
    } else if !trimmedOwner.isEmpty {
      repositoryStrip
    }
  }

  /// The address the repository gets, with who can see it.
  private var repositoryStrip: some View {
    let tone = isPrivate ? ADEColor.success : ADEColor.warning
    return HStack(spacing: 10) {
      Text(repositoryAddress)
        .font(.system(.caption, design: .monospaced))
        .foregroundStyle(hasProjectName ? ADEColor.textSecondary : ADEColor.textMuted)
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .truncationMode(.middle)
      Spacer(minLength: 0)
      Label(isPrivate ? "Private" : "Public", systemImage: isPrivate ? "lock.fill" : "globe")
        .labelStyle(.titleAndIcon)
        .font(.caption.weight(.semibold))
        .foregroundStyle(tone)
        .fixedSize()
    }
    .padding(.horizontal, 12)
    .frame(minHeight: 40)
    .background(ADEColor.recessedBackground.opacity(0.55), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .padding(12)
    .animation(.easeOut(duration: 0.18), value: isPrivate)
    .accessibilityElement(children: .combine)
  }
}

enum ProjectCloneTab: String, CaseIterable, Identifiable {
  case url
  case repos

  var id: String { rawValue }
  var label: String { self == .url ? "URL" : "My repos" }
}

struct RemoteProjectCloneForm: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  var machineKey: String? = nil
  @Binding var tab: ProjectCloneTab
  @Binding var url: String
  @Binding var name: String
  @Binding var parentDir: String
  let isSubmitting: Bool
  var showFooterButtons: Bool = true
  let onChooseParent: () -> Void
  let onCancel: () -> Void
  let onClone: () -> Void

  @State private var repos: [MobileGitHubRepoSummary] = []
  @State private var repoSearch = ""
  @State private var reposLoading = false
  @State private var reposError: String?

  private var trimmedUrl: String { url.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var hasGitHubHost: Bool {
    if trimmedUrl.lowercased().hasPrefix("git@github.com:") {
      return true
    }
    guard let host = URL(string: trimmedUrl)?.host?.lowercased() else { return false }
    return host == "github.com" || host.hasSuffix(".github.com")
  }
  private var canClone: Bool {
    hasGitHubHost
      && !trimmedName.isEmpty
      && !parentDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Picker("Clone mode", selection: $tab) {
        ForEach(ProjectCloneTab.allCases) { option in
          Text(option.label).tag(option)
        }
      }
      .pickerStyle(.segmented)

      if tab == .url {
        urlFields
      } else {
        repoList
      }

      ProjectField(label: "Folder name") {
        TextField("repo", text: $name)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
      }
      ProjectField(label: "Parent folder") {
        HStack(spacing: 8) {
          TextField("/Users/admin/Projects", text: $parentDir)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.system(.callout, design: .monospaced))
          Button(action: onChooseParent) {
            Image(systemName: "folder")
          }
          .buttonStyle(ProjectIconButtonStyle())
        }
      }
      if !parentDir.isEmpty && !trimmedName.isEmpty {
        InlineProjectNotice(message: projectJoinPath(parentDir, trimmedName), tone: .muted)
      }
      if showFooterButtons {
        Button("Clone repository", action: onClone)
          .buttonStyle(ProjectPinnedPrimaryButtonStyle())
          .disabled(!canClone || isSubmitting)
      }
    }
  }

  private var urlFields: some View {
    ProjectField(label: "Repository URL") {
      TextField("https://github.com/owner/repo", text: $url)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .font(.system(.callout, design: .monospaced))
        .onSubmit {
          fillNameFromUrlIfNeeded()
        }
        .onChange(of: url) { _, _ in
          fillNameFromUrlIfNeeded()
        }
    }
  }

  private var repoList: some View {
    VStack(alignment: .leading, spacing: 10) {
      if reposLoading {
        ProgressView("Loading repositories...")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      if let reposError {
        InlineProjectNotice(message: reposError, tone: .danger)
      }
      if !repos.isEmpty {
        ADESettingsRows {
          ForEach(repos) { repo in
            Button {
              url = repo.cloneUrl
              name = repo.name
              tab = .url
            } label: {
              GitHubRepositoryRow(
                owner: repo.owner,
                fullName: repo.fullName,
                defaultBranch: repo.defaultBranch,
                isPrivate: repo.isPrivate
              ) {
                ADESettingsChevron()
              }
            }
            .buttonStyle(ADEKitRowButtonStyle())
          }
        }
      }
    }
    .searchable(text: $repoSearch, placement: .navigationBarDrawer(displayMode: .always), prompt: "owner/repo")
    .task(id: repoSearch) {
      guard tab == .repos else { return }
      try? await Task.sleep(nanoseconds: 300_000_000)
      guard !Task.isCancelled else { return }
      await loadRepos()
    }
  }

  private func loadRepos() async {
    reposLoading = true
    reposError = nil
    do {
      repos = try await syncService.listMachineGitHubRepos(search: repoSearch, onMachine: machineKey)
    } catch {
      reposError = SyncUserFacingError.message(for: error)
    }
    reposLoading = false
  }

  private func fillNameFromUrlIfNeeded() {
    guard name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let derived = projectNameFromGitHubUrl(url)
    else { return }
    name = derived
  }
}

/// Bottom-pinned CTA bar container used inside `.safeAreaInset(edge: .bottom)`.
/// Scrolled content fades into the sheet's own page color. The fade bleeds past
/// both side safe areas, so nothing stops short at the iPhone Duo's side rail.
struct ProjectPinnedCTABar<Content: View>: View {
  @ViewBuilder var content: () -> Content

  var body: some View {
    content()
      .padding(.horizontal, 20)
      .padding(.top, 20)
      .padding(.bottom, 12)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity)
      .background {
        VStack(spacing: 0) {
          LinearGradient(
            colors: [ADEColor.pageBackground.opacity(0), ADEColor.pageBackground],
            startPoint: .top,
            endPoint: .bottom
          )
          .frame(height: 20)
          ADEColor.pageBackground
        }
        .ignoresSafeArea(edges: [.bottom, .horizontal])
        .allowsHitTesting(false)
      }
  }
}

/// Full-width 50pt primary CTA button pinned at the bottom of sheet steps.
struct ProjectPinnedPrimaryButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    configuration.label
      .font(.body.weight(.semibold))
      .foregroundStyle(Color.white)
      .frame(maxWidth: .infinity, minHeight: 50)
      .background {
        // Slight shading toward the bottom, and one light line on the top edge.
        shape
          .fill(ADEColor.accent)
          .overlay(shape.fill(LinearGradient(
            colors: [Color.black.opacity(0), Color.black.opacity(0.14)],
            startPoint: .top,
            endPoint: .bottom
          )))
          .overlay(shape.strokeBorder(LinearGradient(
            colors: [Color.white.opacity(0.30), Color.white.opacity(0)],
            startPoint: .top,
            endPoint: UnitPoint(x: 0.5, y: 0.35)
          ), lineWidth: 1))
          .opacity(configuration.isPressed ? 0.82 : 1)
      }
      .contentShape(shape)
      .modifier(ADEKitDisabledDim())
  }
}

private struct ProjectField<Content: View>: View {
  let label: String
  let content: Content

  init(label: String, @ViewBuilder content: () -> Content) {
    self.label = label
    self.content = content()
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(label)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
      content
        .padding(12)
        .background(ADEColor.cardBackground.opacity(0.72), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .stroke(ADEColor.border.opacity(0.75), lineWidth: 1)
        )
    }
  }
}

enum InlineProjectNoticeTone {
  case muted
  case danger
}

struct InlineProjectNotice: View {
  let message: String
  let tone: InlineProjectNoticeTone

  var body: some View {
    Text(message)
      // A folder path is monospaced; a sentence is not.
      .font(isPath ? .system(.caption, design: .monospaced) : .footnote)
      .foregroundStyle(tone == .danger ? ADEColor.danger : ADEColor.textMuted)
      .lineLimit(tone == .danger ? nil : 3)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(10)
      .background((tone == .danger ? ADEColor.danger : ADEColor.recessedBackground).opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  private var isPath: Bool { projectTextIsPath(message) }
}

/// A folder path, on any computer: a POSIX or home path, a Windows drive
/// path (`C:\` or `C:/`), or a UNC share (`\\server\share`).
func projectTextIsPath(_ text: String) -> Bool {
  if text.hasPrefix("/") || text.hasPrefix("~") || text.hasPrefix("\\\\") { return true }
  return text.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil
}

struct ProjectPrimaryButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(Color.white)
      .padding(.horizontal, 16)
      .frame(minHeight: 44)
      .background(ADEColor.accent.opacity(configuration.isPressed ? 0.80 : 1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .opacity(configuration.isPressed ? 0.88 : 1)
      .modifier(ADEKitDisabledDim())
  }
}

struct ProjectSecondaryButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textSecondary)
      .padding(.horizontal, 16)
      .frame(minHeight: 44)
      .background(ADEColor.cardBackground.opacity(configuration.isPressed ? 0.90 : 0.62), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(ADEColor.border.opacity(0.75), lineWidth: 1)
      )
      .modifier(ADEKitDisabledDim())
  }
}

private struct ProjectIconButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textSecondary)
      .frame(width: 38, height: 38)
      .background(ADEColor.recessedBackground.opacity(configuration.isPressed ? 0.75 : 1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
  }
}

private func projectJoinPath(_ parent: String, _ name: String) -> String {
  let trimmed = parent.hasSuffix("/") ? String(parent.dropLast()) : parent
  guard !name.isEmpty else { return trimmed }
  return "\(trimmed)/\(name)"
}

private func projectNameFromGitHubUrl(_ value: String) -> String? {
  let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return nil }
  let noGit = trimmed.hasSuffix(".git") ? String(trimmed.dropLast(4)) : trimmed
  let separators = CharacterSet(charactersIn: "/:")
  return noGit
    .components(separatedBy: separators)
    .last?
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .nilIfEmpty
}

private extension String {
  var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}

// MARK: - Publish to GitHub

/// GitHub refused to let DAEX create a repository: where the person allows it.
struct ProjectGitHubApproval: Equatable {
  let manageURL: URL
  /// GitHub's own new-repository page with the name filled in.
  let newRepositoryURL: URL?

  /// Nil for any other failure, and for an address that is not GitHub's.
  init?(_ error: Error) {
    guard let change = error as? AccountProjectsClient.ChangeError,
          let manageURL = Self.gitHubURL(change.manageUrl) else { return nil }
    self.manageURL = manageURL
    newRepositoryURL = Self.gitHubURL(change.githubNewUrl)
  }

  static func gitHubURL(_ text: String?) -> URL? {
    guard let text, let url = URL(string: text), url.scheme == "https", url.host?.lowercased() == "github.com" else { return nil }
    return url
  }
}

/// One tap to GitHub's approval page, then the same button again.
struct ProjectGitHubApprovalCard: View {
  let approval: ProjectGitHubApproval
  let owner: String
  /// The sheet's button, named in the sentence: "Publish".
  let retryTitle: String
  /// An empty repository the person makes on GitHub works too.
  var offersNewRepository = false
  /// Publishes into the empty repository the person made; nil hides the button.
  var onUseExisting: (() -> Void)? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: "lock.shield")
          .font(.system(size: 17, weight: .medium))
          .foregroundStyle(ADEColor.warning)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text("GitHub needs your approval")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("Let \(Brand.name) create repositories for \(owner). Then come back and tap \(retryTitle) again.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      Link(destination: approval.manageURL) {
        Label("Approve on GitHub", systemImage: "arrow.up.right")
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      .accessibilityIdentifier("Project.ApproveOnGitHub")
      if offersNewRepository, let url = approval.newRepositoryURL {
        Link("Or create an empty repository yourself", destination: url)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.accentText)
          .frame(maxWidth: .infinity, minHeight: 32)
        if let onUseExisting {
          Text("Make it private and empty: no README, commits or branches. Let \(Brand.name) access it on GitHub, then use it here.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          Button("Use existing empty repository", action: onUseExisting)
            .buttonStyle(ADEKitButtonStyle(wide: true))
            .accessibilityIdentifier("Project.Approval.UseExistingRepository")
        }
      }
    }
    .padding(14)
    .adeKitCard(padding: nil)
  }
}

/// Puts a private DAEX project on GitHub: the New project card's owner,
/// repository, description and visibility, for a project that already exists.
/// The account server copies every branch, so no computer has to be on.
struct ProjectPublishSheet: View {
  let project: AccountProject

  @ObservedObject private var store = AccountProjectStore.shared
  @ObservedObject private var github = GitHubAccountConnection.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL

  @State private var owner = ""
  @State private var customRepository: String?
  @State private var repositoryDescription = ""
  @State private var publishing = false
  @State private var errorText: String?
  /// GitHub already has the shown owner and name: offer to use it if it is empty.
  @State private var offersExistingRepository = false
  @State private var approval: ProjectGitHubApproval?
  @State private var published: Published?

  private struct Published: Equatable {
    let fullName: String
    let url: URL?
  }

  private var trimmedOwner: String { owner.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var repositoryName: String {
    ProjectRepositoryName.effective(custom: customRepository, projectName: project.shownName)
  }
  private var canPublish: Bool {
    github.state.isConnected && GitHubOwnerName.isValid(trimmedOwner) && ProjectRepositoryName.isValid(repositoryName)
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 16) {
          if let published {
            RemoteProjectSuccessView(
              title: "\(project.shownName) is on GitHub",
              detail: published.fullName,
              notice: nil,
              canOpen: published.url != nil,
              openTitle: "View on GitHub",
              onStay: { dismiss() },
              onOpen: {
                if let url = published.url { openURL(url) }
                dismiss()
              }
            )
          } else {
            repositoryCard
            if let approval {
              ProjectGitHubApprovalCard(
                approval: approval, owner: trimmedOwner, retryTitle: "Publish", offersNewRepository: true,
                onUseExisting: { Task { await publish(existingEmptyRepo: true) } }
              )
            } else if let errorText {
              InlineProjectNotice(message: errorText, tone: .danger)
              if offersExistingRepository {
                Button("Use existing empty repository") {
                  Task { await publish(existingEmptyRepo: true) }
                }
                .buttonStyle(ADEKitButtonStyle(wide: true))
                .disabled(!canPublish || publishing)
                .accessibilityIdentifier("Project.Publish.UseExistingRepository")
              }
            }
          }
        }
        .padding(20)
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
      }
      .scrollEdgeEffectStyle(.soft, for: .top)
      .safeAreaInset(edge: .bottom) {
        if published == nil, github.state.isConnected {
          ProjectPinnedCTABar {
            Button {
              Task { await publish() }
            } label: {
              if publishing {
                HStack(spacing: 8) {
                  ProgressView().tint(.white)
                  Text("Publishing\u{2026}")
                }
              } else {
                Text("Publish")
              }
            }
            .buttonStyle(ProjectPinnedPrimaryButtonStyle())
            .disabled(!canPublish || publishing)
            .accessibilityIdentifier("Project.Publish")
          }
        }
      }
      .adeAtmosphericBackground(.sheet)
      .navigationTitle(published == nil ? "Publish to GitHub" : "")
      .navigationBarTitleDisplayMode(.inline)
      // No bar fill: on the iPhone Duo its edge stops short at the side rail.
      .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
      .modifier(KeepsSheetHeader())
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close") { dismiss() }
            .disabled(publishing)
        }
      }
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(publishing)
    .task { await github.refreshStatus() }
    .onChange(of: github.state.login, initial: true) { _, login in owner = login ?? "" }
    // The approval names one owner; an error and its offer, one repository.
    .onChange(of: trimmedOwner) { _, _ in approval = nil }
    .onChange(of: "\(trimmedOwner)/\(repositoryName)") { _, _ in
      errorText = nil
      offersExistingRepository = false
    }
  }

  private var repositoryCard: some View {
    ADESettingsRows {
      HStack(spacing: 12) {
        ADEProviderMark(assetName: "ProviderGitHub", size: 22)
        VStack(alignment: .leading, spacing: 2) {
          Text(project.shownName)
            .font(.body.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text("Creates a repository with every branch and its history.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 13)

      if github.state.isConnected {
        ProjectRepositoryRows(
          projectName: project.shownName,
          owner: $owner,
          customRepository: $customRepository,
          repositoryDescription: $repositoryDescription,
          isPrivate: .constant(true),
          publicUnavailableNote: "Publishing as Public requires \(Brand.name) Desktop so \(Brand.name) can scan your history for secrets first.",
          isSubmitting: publishing
        )
      } else {
        VStack(alignment: .leading, spacing: 10) {
          Text("Connect GitHub to choose an owner and create the repository.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          GitHubAuthRecoveryControls(connectAccessibilityIdentifier: "Project.Publish.ConnectGitHub")
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 13)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
  }

  private func publish(existingEmptyRepo: Bool = false) async {
    guard canPublish, !publishing else { return }
    publishing = true
    errorText = nil
    offersExistingRepository = false
    approval = nil
    defer { publishing = false }
    let description = repositoryDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    do {
      let result = try await store.publishDirect(
        projectId: project.id,
        owner: trimmedOwner,
        name: repositoryName,
        description: description.isEmpty ? nil : description,
        // Always private: this phone can't scan the history for secrets.
        isPrivate: true,
        existingEmptyRepo: existingEmptyRepo
      )
      ADEHaptics.success()
      published = Published(fullName: result.fullName, url: ProjectGitHubApproval.gitHubURL(result.htmlUrl))
    } catch {
      let change = error as? AccountProjectsClient.ChangeError
      if change?.unconfirmed == true {
        // The answer was lost: the account's list says whether it finished.
        await store.refresh(startingNow: true)
        if let now = store.liveProjects.first(where: { $0.id == project.id }), now.isGitHub {
          ADEHaptics.success()
          published = Published(
            fullName: now.addressLabel,
            url: ProjectGitHubApproval.gitHubURL("https://\(now.host)/\(now.owner)/\(now.name)")
          )
          return
        }
      }
      ADEHaptics.error()
      approval = ProjectGitHubApproval(error)
      offersExistingRepository = change?.code == "repo_name_taken"
      errorText = change?.message ?? SyncUserFacingError.message(for: error)
    }
  }
}
