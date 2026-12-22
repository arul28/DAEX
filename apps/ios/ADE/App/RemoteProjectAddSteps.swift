import SwiftUI

// The steps of Add project (`RemoteProjectAddSheet`): the 2-door cards, the
// choice cards, the folder browser, the create and clone forms, the GitHub
// list, and their shared styles. Each step runs on the computer the sheet
// passes as `machineKey`.

enum RemoteProjectChoiceIcon {
  case system(String)
  case asset(String)
  case glassFolder
  case layeredGitHub
}

/// Custom front flap path for the sculpted glass folder miniature.
private struct GlassFolderFlapShape: Shape {
  func path(in rect: CGRect) -> Path {
    let w = rect.width
    let h = rect.height
    var p = Path()
    p.move(to: CGPoint(x: w * 0.11, y: h * 0.28))
    p.addLine(to: CGPoint(x: w * 0.38, y: h * 0.28))
    p.addCurve(
      to: CGPoint(x: w * 0.54, y: h * 0.38),
      control1: CGPoint(x: w * 0.44, y: h * 0.28),
      control2: CGPoint(x: w * 0.47, y: h * 0.38)
    )
    p.addLine(to: CGPoint(x: w * 0.89, y: h * 0.38))
    p.addQuadCurve(to: CGPoint(x: w * 0.96, y: h * 0.46), control: CGPoint(x: w * 0.96, y: h * 0.38))
    p.addLine(to: CGPoint(x: w * 0.93, y: h * 0.89))
    p.addQuadCurve(to: CGPoint(x: w * 0.85, y: h * 0.97), control: CGPoint(x: w * 0.92, y: h * 0.97))
    p.addLine(to: CGPoint(x: w * 0.15, y: h * 0.97))
    p.addQuadCurve(to: CGPoint(x: w * 0.07, y: h * 0.89), control: CGPoint(x: w * 0.08, y: h * 0.97))
    p.addLine(to: CGPoint(x: w * 0.04, y: h * 0.36))
    p.addQuadCurve(to: CGPoint(x: w * 0.11, y: h * 0.28), control: CGPoint(x: w * 0.04, y: h * 0.28))
    p.closeSubpath()
    return p
  }
}

/// Sculpted frosted-glass folder miniature using native SwiftUI paths and gradients.
private struct GlassFolderMiniature: View {
  @Environment(\.colorScheme) private var colorScheme
  var size: CGFloat = 46

  var body: some View {
    let w = size
    let h = size * 0.86
    let specular = colorScheme == .dark ? Color.white.opacity(0.26) : Color.white.opacity(0.92)
    let rose = Color(red: 0.86, green: 0.48, blue: 0.58)
    let gold = Color(red: 0.94, green: 0.74, blue: 0.44)

    ZStack {
      // Back wall
      RoundedRectangle(cornerRadius: w * 0.15, style: .continuous)
        .fill(
          LinearGradient(
            colors: [ADEColor.accent.opacity(0.55), ADEColor.accentDeep.opacity(0.32)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          )
        )
        .frame(width: w * 0.84, height: h * 0.78)
        .offset(y: -h * 0.04)

      // Peeking tinted paper sheets
      RoundedRectangle(cornerRadius: w * 0.09, style: .continuous)
        .fill(gold.opacity(colorScheme == .dark ? 0.52 : 0.44))
        .overlay(
          RoundedRectangle(cornerRadius: w * 0.09, style: .continuous)
            .stroke(specular.opacity(0.65), lineWidth: 0.75)
        )
        .frame(width: w * 0.58, height: h * 0.52)
        .rotationEffect(.degrees(-3.5))
        .offset(y: -h * 0.16)

      RoundedRectangle(cornerRadius: w * 0.09, style: .continuous)
        .fill(rose.opacity(colorScheme == .dark ? 0.48 : 0.38))
        .overlay(
          RoundedRectangle(cornerRadius: w * 0.09, style: .continuous)
            .stroke(specular.opacity(0.65), lineWidth: 0.75)
        )
        .frame(width: w * 0.64, height: h * 0.52)
        .rotationEffect(.degrees(2.0))
        .offset(y: -h * 0.09)

      // Frosted front flap + specular rim
      GlassFolderFlapShape()
        .fill(
          LinearGradient(
            colors: [
              ADEColor.cardBackground.opacity(0.72),
              ADEColor.surfaceBackground.opacity(0.94),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
        .overlay(
          GlassFolderFlapShape()
            .stroke(
              LinearGradient(
                colors: [specular, ADEColor.border.opacity(0.45)],
                startPoint: .top,
                endPoint: .bottom
              ),
              lineWidth: 1.1
            )
        )

      Capsule()
        .fill(ADEColor.textPrimary.opacity(0.18))
        .frame(width: w * 0.32, height: 2.2)
        .offset(y: h * 0.24)
    }
    .frame(width: w, height: h)
    .accessibilityHidden(true)
  }
}

/// Stacked repository card miniature with two recessed back edges and a live visibility pill.
private struct LayeredGitHubMiniature: View {
  @Environment(\.colorScheme) private var colorScheme
  var size: CGFloat = 48
  var isPrivate: Bool = true

  var body: some View {
    let w = size
    let h = size * 0.78
    let specular = colorScheme == .dark ? Color.white.opacity(0.20) : Color.white.opacity(0.92)
    let frontShape = RoundedRectangle(cornerRadius: w * 0.20, style: .continuous)

    ZStack {
      RoundedRectangle(cornerRadius: w * 0.18, style: .continuous)
        .fill(ADEColor.cardBackground)
        .overlay(RoundedRectangle(cornerRadius: w * 0.18, style: .continuous).stroke(ADEColor.border, lineWidth: 0.8))
        .frame(width: w * 0.74, height: h * 0.74)
        .offset(y: -7)
        .opacity(0.32)

      RoundedRectangle(cornerRadius: w * 0.18, style: .continuous)
        .fill(ADEColor.cardBackground)
        .overlay(RoundedRectangle(cornerRadius: w * 0.18, style: .continuous).stroke(ADEColor.border, lineWidth: 0.8))
        .frame(width: w * 0.86, height: h * 0.82)
        .offset(y: -3.5)
        .opacity(0.62)

      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 4) {
          Image("ProviderGitHub")
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: w * 0.28, height: w * 0.28)
            .foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 2)
          Image(systemName: isPrivate ? "lock.fill" : "globe")
            .font(.system(size: max(8, w * 0.16), weight: .bold))
            .foregroundStyle(ADEColor.accent)
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
            .background(ADEColor.accent.opacity(0.14), in: Capsule())
        }
        Spacer(minLength: 3)
        VStack(alignment: .leading, spacing: 3) {
          Capsule()
            .fill(ADEColor.textPrimary.opacity(0.24))
            .frame(width: w * 0.56, height: 2.6)
          Capsule()
            .fill(ADEColor.textPrimary.opacity(0.14))
            .frame(width: w * 0.34, height: 2.6)
        }
      }
      .padding(6)
      .frame(width: w, height: h)
      .background(ADEColor.cardBackground, in: frontShape)
      .overlay(
        frontShape.stroke(
          LinearGradient(colors: [specular, ADEColor.border], startPoint: .top, endPoint: .bottom),
          lineWidth: 1
        )
      )
    }
    .frame(width: w, height: h + 8)
    .accessibilityHidden(true)
  }
}

private enum CreateBridgeDestination: Equatable {
  case gitHub
  case privateSync
  case computer
}

/// Compact 96pt destination flow bridge showing how a new project connects to
/// GitHub, Private sync, or this computer. Animates one Path.trim pulse on
/// destination change and hides at accessibility Dynamic Type sizes.
private struct DestinationFlowBridge: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  let destination: CreateBridgeDestination
  let projectName: String
  let owner: String
  let isPrivate: Bool
  let folderPath: String

  @State private var pulseProgress: CGFloat = 0
  @State private var pulseOpacity: Double = 0

  private var leftCaption: String {
    let trimmed = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "New project" : trimmed
  }

  private var rightCaption: String {
    switch destination {
    case .gitHub:
      let slug = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
      let own = owner.trimmingCharacters(in: .whitespacesAndNewlines)
      if !own.isEmpty && !slug.isEmpty { return "\(own)/\(slug)" }
      if !own.isEmpty { return own }
      return "GitHub"
    case .privateSync:
      return "All your devices"
    case .computer:
      return folderPath.isEmpty ? "This computer" : folderPath
    }
  }

  private var voiceOverSummary: String {
    switch destination {
    case .gitHub:
      return "New project saves to GitHub as a \(isPrivate ? "private" : "public") repository"
    case .privateSync:
      return "New project saves to private sync across your devices"
    case .computer:
      return "New project stays on this computer"
    }
  }

  var body: some View {
    if !dynamicTypeSize.isAccessibilitySize {
      let stageShape = RoundedRectangle(cornerRadius: 18, style: .continuous)
      let rose = Color(red: 0.86, green: 0.44, blue: 0.56)

      HStack(spacing: 10) {
        VStack(spacing: 5) {
          GlassFolderMiniature(size: 46)
          Text(leftCaption)
            .font(.caption2.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.tail)
        }
        .frame(maxWidth: .infinity)

        ZStack {
          GeometryReader { proxy in
            let w = proxy.size.width
            let midY = proxy.size.height / 2
            let path = Path { p in
              if destination == .computer {
                p.move(to: CGPoint(x: w * 0.14, y: midY))
                p.addLine(to: CGPoint(x: w * 0.86, y: midY))
              } else {
                p.move(to: CGPoint(x: 2, y: midY))
                p.addLine(to: CGPoint(x: w - 2, y: midY))
              }
            }

            if destination == .computer {
              path.stroke(
                ADEColor.accent.opacity(0.45),
                style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [4, 4])
              )
            } else {
              path.stroke(
                LinearGradient(
                  colors: [ADEColor.accentDeep.opacity(0.75), ADEColor.accent],
                  startPoint: .leading,
                  endPoint: .trailing
                ),
                style: StrokeStyle(lineWidth: 1.5, lineCap: .round)
              )
              path
                .trim(from: max(0, pulseProgress - 0.25), to: min(1, pulseProgress))
                .stroke(ADEColor.accent, style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
                .opacity(pulseOpacity)
            }
          }
          .frame(height: 28)

          Image(systemName: destination == .gitHub ? "arrow.right" : destination == .privateSync ? "arrow.left.arrow.right" : "checkmark")
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(width: 24, height: 24)
            .background(ADEColor.cardBackground, in: Circle())
            .overlay(Circle().stroke(ADEColor.border, lineWidth: 1))
        }
        .frame(width: 82)
        .padding(.bottom, 14)

        VStack(spacing: 5) {
          destinationMiniature
            .frame(height: 44)
          Text(rightCaption)
            .font(destination == .privateSync ? .caption2.weight(.medium) : .system(.caption2, design: .monospaced))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        .frame(maxWidth: .infinity)
      }
      .padding(.horizontal, 14)
      .frame(height: 96)
      .frame(maxWidth: .infinity)
      .background {
        ZStack {
          ADEColor.recessedBackground
          LinearGradient(
            colors: [ADEColor.accent.opacity(0.07), rose.opacity(0.06)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          )
        }
        .clipShape(stageShape)
      }
      .overlay(stageShape.stroke(ADEColor.border.opacity(colorScheme == .dark ? 0.85 : 0.70), lineWidth: 1))
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(voiceOverSummary)
      .onChange(of: destination) { _, next in
        guard !reduceMotion, next != .computer else { return }
        pulseProgress = 0
        pulseOpacity = 0.95
        withAnimation(.easeOut(duration: 0.6)) {
          pulseProgress = 1.25
        }
        withAnimation(.easeOut(duration: 0.2).delay(0.42)) {
          pulseOpacity = 0
        }
      }
    }
  }

  @ViewBuilder
  private var destinationMiniature: some View {
    switch destination {
    case .gitHub:
      LayeredGitHubMiniature(size: 46, isPrivate: isPrivate)
    case .privateSync:
      ZStack {
        RoundedRectangle(cornerRadius: 9, style: .continuous)
          .fill(ADEColor.cardBackground)
          .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(ADEColor.border, lineWidth: 0.8))
          .frame(width: 40, height: 30)
          .offset(y: -4)
          .opacity(0.50)
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(ADEColor.cardBackground)
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .stroke(ADEColor.accent.opacity(0.45), lineWidth: 1)
          )
          .frame(width: 46, height: 36)
          .overlay {
            Image(systemName: "icloud.fill")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.accent)
          }
      }
    case .computer:
      VStack(spacing: 2) {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(ADEColor.cardBackground)
          .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).stroke(ADEColor.border, lineWidth: 1))
          .frame(width: 40, height: 26)
          .overlay(alignment: .bottomTrailing) {
            Circle()
              .fill(ADEColor.success)
              .frame(width: 5, height: 5)
              .padding(4)
          }
        Capsule()
          .fill(ADEColor.border)
          .frame(width: 48, height: 3.5)
      }
    }
  }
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
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 44, height: 44)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    case .asset(let name):
      Image(name)
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .frame(width: 22, height: 22)
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 44, height: 44)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    case .glassFolder:
      GlassFolderMiniature(size: 52)
        .frame(width: 60, height: 52)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(ADEColor.border.opacity(0.65), lineWidth: 1)
        )
    case .layeredGitHub:
      LayeredGitHubMiniature(size: 48)
        .frame(width: 60, height: 52)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(ADEColor.border.opacity(0.65), lineWidth: 1)
        )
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
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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

  @ViewBuilder
  private var iconView: some View {
    switch icon {
    case .system(let symbol):
      Image(systemName: symbol)
        .font(.body.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
    case .asset(let name):
      Image(name)
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .frame(width: 20, height: 20)
        .foregroundStyle(ADEColor.textPrimary)
    case .glassFolder:
      GlassFolderMiniature(size: 32)
    case .layeredGitHub:
      LayeredGitHubMiniature(size: 32)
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

struct RemoteProjectCreateForm: View {
  @Binding var name: String
  @Binding var parentDir: String
  /// "Publish to GitHub": nil hides the destination picker (the phone is not
  /// signed in to an ADE account, so the project stays on the computer anyway).
  var publish: Binding<Bool>? = nil
  let connected: Bool
  @Binding var owner: String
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
  private var canCreate: Bool {
    !trimmedName.isEmpty
      && !trimmedName.hasPrefix(".")
      && !trimmedName.contains("/")
      && !trimmedName.contains("\\")
      && (publish != nil || !parentDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      && (publish?.wrappedValue != true || connected && !owner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
  }

  private var bridgeDestination: CreateBridgeDestination {
    guard let publish else { return .computer }
    return publish.wrappedValue ? .gitHub : .privateSync
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      DestinationFlowBridge(
        destination: bridgeDestination,
        projectName: trimmedName,
        owner: owner,
        isPrivate: isPrivate,
        folderPath: parentDir
      )

      ProjectField(label: "Project name") {
        TextField("my-new-project", text: $name)
          .font(.body)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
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

  private func destinationSection(_ publish: Binding<Bool>) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      ADESettingsSection("Where it lives") {
        ADESettingsRows {
          Button {
            publish.wrappedValue = false
          } label: {
            ADESettingsRow(
              title: "Private sync",
              hint: "Synced privately across your \(Brand.name) devices. Publish to GitHub anytime.",
              symbol: "lock.shield",
              tint: publish.wrappedValue ? .slate : .accent
            ) {
              if !publish.wrappedValue {
                Image(systemName: "checkmark")
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(ADEColor.accent)
              }
            }
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .disabled(isSubmitting)
          .accessibilityAddTraits(!publish.wrappedValue ? .isSelected : [])

          Button {
            publish.wrappedValue = true
          } label: {
            HStack(spacing: 12) {
              ADEProviderMark(assetName: "ProviderGitHub", size: 15)
                .frame(width: 28, height: 28)
                .background(
                  (publish.wrappedValue ? ADEColor.accent.opacity(0.14) : ADEKit.track),
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
              VStack(alignment: .leading, spacing: 2) {
                Text("GitHub")
                  .font(.subheadline.weight(.medium))
                  .foregroundStyle(ADEColor.textPrimary)
                Text("A repository you can share.")
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              .layoutPriority(1)
              Spacer(minLength: 8)
              if publish.wrappedValue {
                Image(systemName: "checkmark")
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(ADEColor.accent)
              }
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .disabled(isSubmitting)
          .accessibilityAddTraits(publish.wrappedValue ? .isSelected : [])
        }
      }

      if publish.wrappedValue {
        ADESettingsRows {
          if !connected {
            ADESettingsRow(
              title: "Connect GitHub",
              hint: "Sign in to choose an owner and create the repository."
            ) {
              Button("Connect", action: onConnect)
                .buttonStyle(ADEKitButtonStyle(prominent: true))
                .disabled(isSubmitting)
            }
          } else {
            ADESettingsRow(title: "Owner") {
              HStack(spacing: 8) {
                PrAvatar(login: owner.trimmingCharacters(in: .whitespacesAndNewlines), size: 22)
                TextField("GitHub owner", text: $owner)
                  .textInputAutocapitalization(.never)
                  .autocorrectionDisabled()
                  .font(.system(.subheadline, design: .monospaced))
              }
              .adeKitField(padding: 8)
            }
            Picker("Visibility", selection: $isPrivate) {
              Text("Private").tag(true)
              Text("Public").tag(false)
            }
            .pickerStyle(.segmented)
            .padding(12)
            if let createdVisibility = createdRepositoryVisibility {
              let actualLabel = createdVisibility ? "private" : "public"
              let message = createdVisibility == isPrivate
                ? "Already created on GitHub as \(actualLabel). Tap Create to finish adding it."
                : "Already created on GitHub as \(actualLabel). Switch back to \(actualLabel) to finish adding it, or pick a new name."
              InlineProjectNotice(message: message, tone: createdVisibility == isPrivate ? .muted : .danger)
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            }
          }
        }
      }
    }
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
struct ProjectPinnedCTABar<Content: View>: View {
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(spacing: 0) {
      Divider()
      content()
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
    }
    .background {
      if reduceTransparency {
        ADEColor.surfaceBackground.ignoresSafeArea(edges: .bottom)
      } else {
        Rectangle()
          .fill(.bar)
          .ignoresSafeArea(edges: .bottom)
      }
    }
  }
}

/// Full-width 50pt primary CTA button pinned at the bottom of sheet steps.
struct ProjectPinnedPrimaryButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.body.weight(.semibold))
      .foregroundStyle(Color.white)
      .frame(maxWidth: .infinity, minHeight: 50)
      .background(
        ADEColor.accent.opacity(configuration.isPressed ? 0.82 : 1),
        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
      )
      .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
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
