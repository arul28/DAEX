import SwiftUI

// Add a project (decision 3): from a folder on a computer, a new project, or
// a repository on GitHub. Each step runs on the computer the user chose, over
// that computer's own link (`onMachine`), so the primary never changes. A
// GitHub project is then added to the ADE account at once, and the user can
// put copies on other online computers.

private enum RemoteProjectAddScreen: Equatable {
  case chooser
  case chooseComputer(ProjectAddFlow)
  case open
  case create
  case clone
  case gitHub
  case parentPicker(ProjectParentPickerTarget)
  case openChoices
  case success
}

private enum ProjectAddFlow: Equatable {
  case open
  case create
  case gitHub
  /// Clone from a URL, from the account's GitHub list.
  case clone

  var screen: RemoteProjectAddScreen {
    switch self {
    case .open: return .open
    case .create: return .create
    case .gitHub: return .gitHub
    case .clone: return .clone
    }
  }
}

private enum ProjectParentPickerTarget: Equatable {
  case create
  case clone
}

/// What the flow added, for the copies step and the success screen.
private struct ProjectAddOutcome: Equatable {
  enum Kind: Equatable {
    /// A new project on the account (or one that came back from a removal).
    case added
    /// The repository was already on the account: the folder is a copy.
    case copy
    /// No GitHub remote (or signed out): the folder is on that computer only.
    case computerOnly
  }

  var kind: Kind
  var name: String
  /// The folder the flow opened, created or cloned. Nil for a GitHub pick
  /// with no copy yet.
  var folder: MobileProjectSummary?
  /// The phone key of the folder's computer.
  var folderPhoneKey: String?
  var computerName: String?
  var accountProject: AccountProject?
  /// The account could not add the project; the brain publishes it later.
  var accountNotice: String?
}

struct RemoteProjectAddSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss

  @State private var screen: RemoteProjectAddScreen = .chooser
  /// The computer the flow works on (a phone key; nil = the primary).
  @State private var targetPhoneKey: String?
  @State private var targetName: String?
  @State private var connectingTargetId: String?
  @State private var createName = ""
  @State private var createParentDir = ""
  @State private var cloneUrl = ""
  @State private var cloneName = ""
  @State private var cloneParentDir = ""
  @State private var cloneTab: ProjectCloneTab = .url
  @State private var browsePath = ""
  @State private var actionError: String?
  @State private var isSubmitting = false
  @State private var outcome: ProjectAddOutcome?
  @State private var publishOwner = ""
  @State private var repositoryPrivate = true
  @State private var createdRepository: GitHubDirectClient.CreatedProjectRepository?
  /// From GitHub reads the account's GitHub sign-in on this phone, with no
  /// computer chosen.
  @State private var gitHubDirect = false
  /// Create's "Publish to GitHub" switch.
  @State private var publishOnCreate = false
  @State private var publishEdited = false
  @ObservedObject private var accountGitHub = GitHubAccountConnection.shared

  private var governsAccount: Bool { accountProjects.governsHub }
  private var targets: [ProjectAddTarget] { syncService.projectAddTargets() }
  private var callKey: String? { syncService.machineCallKey(targetPhoneKey) }

  private var title: String {
    switch screen {
    case .chooser: return "Add a project"
    case .chooseComputer: return "Choose a computer"
    case .open: return "From a computer"
    case .create: return "Create a new project"
    case .clone: return "Clone from GitHub"
    case .gitHub: return "From GitHub"
    case .parentPicker: return "Choose parent directory"
    case .openChoices: return "Open project"
    // The card says what was added.
    case .success: return ""
    }
  }

  var body: some View {
    NavigationStack {
      ZStack {
        ADEColor.pageBackground.ignoresSafeArea()
        ScrollView {
          VStack(spacing: 16) {
            switch screen {
            case .chooser:
              projectChooser
            case .openChoices:
              openChoices
            case .chooseComputer(let flow):
              computerChooser(for: flow)
            case .open:
              targetLine
              RemoteProjectDirectoryBrowser(
                mode: .open,
                machineKey: callKey,
                path: $browsePath,
                isSubmitting: isSubmitting,
                onCancel: { screen = .chooser },
                onChoose: { rootPath in
                  guard !isSubmitting else { return }
                  Task { await openProject(rootPath: rootPath) }
                }
              )
            case .create:
              if !governsAccount { targetLine }
              RemoteProjectCreateForm(
                name: $createName,
                parentDir: $createParentDir,
                publish: governsAccount ? Binding(get: { publishOnCreate }, set: { publishOnCreate = $0; publishEdited = true }) : nil,
                connected: accountGitHub.state.isConnected,
                owner: $publishOwner,
                isPrivate: $repositoryPrivate,
                createdRepositoryVisibility: matchingCreatedRepositoryVisibility,
                onConnect: { Task { await accountGitHub.connect() } },
                isSubmitting: isSubmitting,
                onChooseParent: { screen = .parentPicker(.create) },
                onCancel: { screen = .chooser },
                onCreate: { Task { await createProject() } }
              )
            case .clone:
              targetLine
              RemoteProjectCloneForm(
                machineKey: callKey,
                tab: $cloneTab,
                url: $cloneUrl,
                name: $cloneName,
                parentDir: $cloneParentDir,
                isSubmitting: isSubmitting,
                onChooseParent: { screen = .parentPicker(.clone) },
                onCancel: { screen = .chooser },
                onClone: { Task { await cloneProject() } }
              )
            case .gitHub where gitHubDirect:
              ProjectAccountGitHubRepoPicker(
                isSubmitting: isSubmitting,
                onPick: { repo in Task { await addGitHubRepo(repo) } },
                onCloneURL: targets.isEmpty ? nil : {
                  gitHubDirect = false
                  cloneTab = .url
                  begin(.clone)
                }
              )
            case .gitHub:
              targetLine
              ProjectGitHubRepoPicker(
                machineKey: callKey,
                computerName: targetName ?? syncService.focusedMachineDisplayName,
                isSubmitting: isSubmitting,
                onPick: { repo in Task { await addGitHubRepo(repo) } },
                onAccountConnected: governsAccount ? { gitHubDirect = true } : nil,
                onCloneURL: {
                  cloneTab = .url
                  screen = .clone
                }
              )
            case .parentPicker(let target):
              RemoteProjectDirectoryBrowser(
                mode: .parent,
                machineKey: callKey,
                path: target == .create ? $createParentDir : $cloneParentDir,
                onCancel: { screen = target == .create ? .create : .clone },
                onChoose: { directory in
                  switch target {
                  case .create:
                    createParentDir = directory
                    screen = .create
                  case .clone:
                    cloneParentDir = directory
                    screen = .clone
                  }
                }
              )
            case .success:
              if let outcome {
                RemoteProjectSuccessView(
                  title: successTitle(outcome),
                  detail: successDetail(outcome),
                  notice: outcome.accountNotice,
                  canOpen: outcome.folder != nil || outcome.accountProject != nil,
                  onStay: { dismiss() },
                  onOpen: { open(outcome) }
                )
              }
            }

            if let actionError {
              InlineProjectNotice(message: actionError, tone: .danger)
            }
          }
          .padding(20)
          .frame(maxWidth: 560)
          .frame(maxWidth: .infinity)
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          if canGoBack {
            Button {
              goBack()
            } label: {
              Label("Back", systemImage: "chevron.left")
            }
          }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close") {
            dismiss()
          }
        }
      }
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .task(id: targetPhoneKey ?? "primary") {
      await loadDefaultParent()
    }
    .task { await account.loadMachines() }
    .task { await accountGitHub.refreshStatus() }
    .onChange(of: accountGitHub.state.login, initial: true) { _, login in
      if !publishEdited || login == nil { publishOnCreate = login != nil }
      publishOwner = login ?? ""
    }
  }

  // MARK: Chooser

  private var projectChooser: some View {
    VStack(spacing: 12) {
      RemoteProjectChoiceCard(icon: .system("plus"), title: "New project",
        subtitle: "Start with a name. Publish to GitHub anytime.", enabled: governsAccount || !targets.isEmpty) {
        if governsAccount { screen = .create } else { begin(.create) }
      }
      RemoteProjectChoiceCard(icon: .system("folder"), title: "Open project",
        subtitle: "From GitHub or a local folder.", enabled: true) { screen = .openChoices }
    }
  }

  private var openChoices: some View {
    VStack(spacing: 12) {
      RemoteProjectChoiceCard(icon: .asset("ProviderGitHub"), title: "From GitHub",
        subtitle: "Choose a repository or enter its address.", enabled: governsAccount || !targets.isEmpty) {
        if governsAccount { gitHubDirect = true; screen = .gitHub } else { begin(.gitHub) }
      }
      RemoteProjectChoiceCard(icon: .system("folder"), title: "Open local folder",
        subtitle: targets.isEmpty ? "Connect a computer to browse its folders." : "Choose a folder on a computer.",
        enabled: !targets.isEmpty) { begin(.open) }
    }
  }

  /// One computer goes straight on; several ask first.
  private func begin(_ flow: ProjectAddFlow) {
    actionError = nil
    let rows = targets
    if rows.count == 1, let only = rows.first, only.isLive {
      choose(only, phoneKey: only.phoneKey, then: flow)
    } else {
      screen = .chooseComputer(flow)
    }
  }

  private func computerChooser(for flow: ProjectAddFlow) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      ADESettingsRows {
        ForEach(targets) { target in
          Button {
            pick(target, then: flow)
          } label: {
            HubCopyRow(
              name: target.name,
              reach: connectingTargetId == target.id ? .connecting : (target.isLive ? .live : .online),
              symbol: target.symbol
            ) {
              if connectingTargetId == target.id {
                ProgressView().controlSize(.small)
              } else {
                ADESettingsChevron()
              }
            }
          }
          .buttonStyle(.plain)
          .disabled(connectingTargetId != nil)
        }
      }
      if targets.contains(where: { !$0.isLive }) {
        Text("\(Brand.name) connects a computer that is not connected when you pick it.")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .padding(.horizontal, 4)
      }
    }
  }

  private func pick(_ target: ProjectAddTarget, then flow: ProjectAddFlow) {
    actionError = nil
    if target.isLive {
      choose(target, phoneKey: target.phoneKey, then: flow)
      return
    }
    guard let accountMachineKey = target.accountMachineKey else { return }
    connectingTargetId = target.id
    Task { @MainActor in
      let result = await syncService.connectForStartOn(accountMachineKey: accountMachineKey)
      connectingTargetId = nil
      switch result {
      case .success(let key): choose(target, phoneKey: key, then: flow)
      case .failure(let failure): actionError = failure.message
      }
    }
  }

  private func choose(_ target: ProjectAddTarget, phoneKey: String?, then flow: ProjectAddFlow) {
    if targetPhoneKey != phoneKey {
      // Folders of the last computer do not apply to this one.
      createParentDir = ""
      cloneParentDir = ""
      browsePath = ""
    }
    targetPhoneKey = phoneKey
    targetName = target.name
    // Signed out, From GitHub keeps today's clone form (URL or the list).
    screen = flow == .gitHub && !governsAccount ? .clone : flow.screen
  }

  /// The computer the step runs on, when the phone has more than one.
  @ViewBuilder
  private var targetLine: some View {
    if targets.count > 1, let targetName {
      HStack(spacing: 6) {
        Image(systemName: "desktopcomputer")
          .font(.system(size: 11, weight: .semibold))
        Text("On \(targetName)")
          .font(.system(size: 12.5, weight: .medium))
        Spacer()
      }
      .foregroundStyle(ADEColor.textSecondary)
    }
  }

  private var canGoBack: Bool {
    // A running step or connect finishes on the computer it started on.
    guard !isSubmitting, connectingTargetId == nil else { return false }
    switch screen {
    case .chooser, .success: return false
    default: return true
    }
  }

  private func goBack() {
    actionError = nil
    switch screen {
    case .chooser, .success:
      break
    case .openChoices, .create: screen = .chooser
    case .chooseComputer, .open, .clone, .gitHub: screen = .openChoices
    case .parentPicker(let target):
      screen = target == .create ? .create : .clone
    }
  }

  private func loadDefaultParent() async {
    guard createParentDir.isEmpty || cloneParentDir.isEmpty || browsePath.isEmpty else { return }
    guard !targets.isEmpty else { return }
    let key = callKey
    guard let parent = try? await syncService.machineProjectDefaultParentDir(onMachine: key), key == callKey else { return }
    if createParentDir.isEmpty { createParentDir = parent }
    if cloneParentDir.isEmpty { cloneParentDir = parent }
    if browsePath.isEmpty { browsePath = parent }
  }

  // MARK: Steps

  private func openProject(rootPath: String) async {
    await runFolderStep(retry: .open) {
      (try await syncService.openMachineProject(rootPath: rootPath, onMachine: callKey), nil)
    }
  }

  private var matchingCreatedRepositoryVisibility: Bool? {
    guard let created = createdRepository else { return nil }
    let owner = publishOwner.trimmingCharacters(in: .whitespacesAndNewlines)
    let name = createName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard created.identity.owner.caseInsensitiveCompare(owner) == .orderedSame,
          created.identity.name.caseInsensitiveCompare(name) == .orderedSame else {
      return nil
    }
    return created.isPrivate
  }

  /// Whether the chosen computer's ADE can publish a folder for the phone.
  private func createProject() async {
    guard !isSubmitting else { return }
    let name = createName.trimmingCharacters(in: .whitespacesAndNewlines)
    if !governsAccount {
      await runFolderStep(retry: .create) {
        (try await syncService.createMachineProject(name: name, parentDir: createParentDir, onMachine: callKey), nil)
      }
      return
    }
    isSubmitting = true
    defer { isSubmitting = false }
    do {
      let project: AccountProject
      if publishOnCreate {
        let owner = publishOwner.trimmingCharacters(in: .whitespacesAndNewlines)
        if let created = createdRepository,
           created.identity.owner.caseInsensitiveCompare(owner) == .orderedSame,
           created.identity.name.caseInsensitiveCompare(name) == .orderedSame {
          if created.isPrivate != repositoryPrivate {
            let actualLabel = created.isPrivate ? "private" : "public"
            actionError = "\(created.identity.owner)/\(created.identity.name) was already created on GitHub as \(actualLabel). Keep \(actualLabel) to finish adding it, change visibility on GitHub first, or choose a new name."
            return
          }
        } else {
          createdRepository = try await GitHubDirectClient.shared.createProjectRepository(owner: owner, name: name, isPrivate: repositoryPrivate)
        }
        guard let created = createdRepository else { return }
        project = try await accountProjects.add(created.identity).project
        createdRepository = nil
      } else {
        project = try await accountProjects.createHosted(name: name)
      }
      actionError = nil
      finish(ProjectAddOutcome(kind: .added, name: project.name, accountProject: project))
    } catch { actionError = changeMessage(error) }
  }

  private func cloneProject() async {
    await runFolderStep(retry: .clone) {
      (try await syncService.cloneMachineProject(url: cloneUrl, name: cloneName, parentDir: cloneParentDir, onMachine: callKey), nil)
    }
  }

  /// Runs one machine step, adds a GitHub folder to the account, then moves
  /// to the copies step (or straight to success). The step can return a
  /// notice for the success card.
  private func runFolderStep(retry: RemoteProjectAddScreen, _ step: () async throws -> (MobileProjectSummary, String?)) async {
    guard !isSubmitting else { return }
    isSubmitting = true
    defer { isSubmitting = false }
    // The computer the step runs on, read before the wait.
    let phoneKey = targetPhoneKey ?? syncService.focusedMachineKey
    let computerName = targetName ?? syncService.focusedMachineDisplayName
    let folder: MobileProjectSummary
    let stepNotice: String?
    do {
      (folder, stepNotice) = try await step()
    } catch {
      actionError = SyncUserFacingError.message(for: error)
      screen = retry
      return
    }
    actionError = nil
    var result = ProjectAddOutcome(
      kind: .computerOnly,
      name: folder.displayName,
      folder: folder,
      folderPhoneKey: phoneKey,
      computerName: computerName,
      accountNotice: stepNotice
    )
    if governsAccount, let identity = AccountProjectIdentity(folder: folder) {
      do {
        let answer = try await accountProjects.add(identity)
        result.accountProject = answer.project
        result.name = answer.project.name
        result.kind = answer.created || answer.revived ? .added : .copy
      } catch {
        // The folder is on the computer; its brain publishes it on its own.
        result.kind = .added
        result.name = identity.name
        result.accountNotice = "Your \(Brand.name) account did not list it yet: \(changeMessage(error)) It appears when \(result.computerName ?? "the computer") checks in."
      }
    }
    finish(result)
  }

  private func addGitHubRepo(_ repo: MobileGitHubRepoSummary) async {
    guard !isSubmitting else { return }
    isSubmitting = true
    defer { isSubmitting = false }
    do {
      let answer = try await accountProjects.add(AccountProjectIdentity(
        owner: repo.owner,
        name: repo.name,
        defaultBranch: repo.defaultBranch.isEmpty ? nil : repo.defaultBranch
      ))
      actionError = nil
      finish(ProjectAddOutcome(
        kind: answer.created || answer.revived ? .added : .copy,
        name: answer.project.name,
        accountProject: answer.project
      ))
    } catch {
      actionError = changeMessage(error)
    }
  }

  private func finish(_ result: ProjectAddOutcome) {
    outcome = result
    screen = .success
  }

  private func changeMessage(_ error: Error) -> String {
    (error as? AccountProjectsClient.ChangeError)?.message ?? SyncUserFacingError.message(for: error)
  }

  // MARK: Success

  private func successTitle(_ result: ProjectAddOutcome) -> String {
    switch result.kind {
    case .added: return "Added \(result.name)"
    case .copy where result.folder == nil: return "\(result.name) is already on your \(Brand.name) account"
    case .copy: return "Added a copy of \(result.name) on \(result.computerName ?? "the computer")"
    case .computerOnly: return "Added \(result.name)"
    }
  }

  private func successDetail(_ result: ProjectAddOutcome) -> String? {
    switch result.kind {
    case .computerOnly where governsAccount:
      return "\(result.name) is on \(result.computerName ?? "this computer") only. Publish it to GitHub to use it from other devices."
    case .computerOnly:
      return result.folder?.rootPath
    case .added, .copy:
      if result.folder == nil { return "Choose a computer when you start work." }
      return result.folder?.rootPath
    }
  }

  private func open(_ result: ProjectAddOutcome) {
    guard let folder = result.folder else {
      if let project = result.accountProject { syncService.openAccountProjectScope(project.id) }
      dismiss()
      return
    }
    let target = (folder: folder, phoneKey: result.folderPhoneKey)
    if let key = syncService.machineCallKey(target.phoneKey) {
      Task { await syncService.openProject(target.folder, onMachine: key) }
    } else {
      syncService.selectProject(target.folder)
    }
    dismiss()
  }
}

struct RemoteProjectSuccessView: View {
  let title: String
  let detail: String?
  let notice: String?
  let canOpen: Bool
  let onStay: () -> Void
  let onOpen: () -> Void

  var body: some View {
    VStack(spacing: 18) {
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 44, weight: .semibold))
        .foregroundStyle(ADEColor.success)
      VStack(spacing: 6) {
        Text(title)
          .font(.system(.title3, design: .rounded).weight(.bold))
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(projectTextIsPath(detail) ? .system(.caption, design: .monospaced) : .system(size: 13.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(3)
            .multilineTextAlignment(.center)
        }
      }
      if let notice {
        InlineProjectNotice(message: notice, tone: .muted)
      }
      HStack(spacing: 10) {
        Button("Done", action: onStay)
          .buttonStyle(ProjectSecondaryButtonStyle())
        if canOpen {
          Button("Open", action: onOpen)
            .buttonStyle(ProjectPrimaryButtonStyle())
        }
      }
    }
    .padding(24)
    .frame(maxWidth: .infinity)
    .background(ADEColor.cardBackground.opacity(0.72), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(ADEColor.success.opacity(0.38), lineWidth: 1)
    )
  }
}
