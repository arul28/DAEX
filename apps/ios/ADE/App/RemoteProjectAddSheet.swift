import SwiftUI

// Add a project (decision 3): from a folder on a computer, a new project, or
// a repository on GitHub. Each step runs on the computer the user chose, over
// that computer's own link (`onMachine`), so the workspace owner never changes. A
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
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.duoLayout) private var duoLayout
  @Namespace private var doorNamespace

  @State private var screen: RemoteProjectAddScreen = .chooser
  @State private var doorSelectionTrigger = 0
  /// The computer the flow works on (a phone key; nil = the workspace owner).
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
  /// The account wants GitHub or a card first: Connect GitHub shows with `actionError`.
  @State private var needsVerification = false
  /// GitHub refused to let the create step make the repository.
  @State private var gitHubApproval: ProjectGitHubApproval?
  /// GitHub already has the shown owner and name: offer to use it if it is empty.
  @State private var offersExistingRepository = false
  @State private var isSubmitting = false
  @State private var outcome: ProjectAddOutcome?
  @State private var publishOwner = ""
  /// nil follows the project name; a typed value stays until it is cleared.
  @State private var customRepository: String?
  @State private var publishDescription = ""
  @State private var repositoryPrivate = true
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
    case .create: return "New project"
    case .clone: return "Clone from GitHub"
    case .gitHub: return "From GitHub"
    case .parentPicker: return "Choose a folder"
    case .openChoices: return "Open project"
    // The card says what was added.
    case .success: return ""
    }
  }

  private var repositoryName: String {
    ProjectRepositoryName.effective(custom: customRepository, projectName: createName)
  }

  private var repositoryOwner: String { publishOwner.trimmingCharacters(in: .whitespacesAndNewlines) }

  /// Where an earlier try at the shown owner and repository stopped.
  private var unfinishedRepository: AccountProjectStore.UnfinishedRepository? {
    accountProjects.unfinishedRepository(owner: repositoryOwner, name: repositoryName)
  }

  /// GitHub may already have the shown repository: check before a new create.
  private var mustCheckRepository: Bool {
    screen == .create && governsAccount && publishOnCreate && unfinishedRepository == .unconfirmed
  }

  /// A create in progress keeps its name and its sheet until the answer.
  private var isCreating: Bool { isSubmitting && screen == .create }

  private var canCreateProject: Bool {
    guard ProjectName.isValid(createName) else { return false }
    if governsAccount {
      if publishOnCreate {
        return accountGitHub.state.isConnected
          && GitHubOwnerName.isValid(repositoryOwner)
          && ProjectRepositoryName.isValid(repositoryName)
          && !mustCheckRepository
      }
      return true
    }
    return !createParentDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var canCloneProject: Bool {
    let trimmedUrl = cloneUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedName = cloneName.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasHost: Bool
    if trimmedUrl.lowercased().hasPrefix("git@github.com:") {
      hasHost = true
    } else if let host = URL(string: trimmedUrl)?.host?.lowercased() {
      hasHost = host == "github.com" || host.hasSuffix(".github.com")
    } else {
      hasHost = false
    }
    return hasHost && !trimmedName.isEmpty && !cloneParentDir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var usesOwnScrollContainer: Bool {
    switch screen {
    case .open, .parentPicker: return true
    default: return false
    }
  }

  var body: some View {
    NavigationStack {
      Group {
        if usesOwnScrollContainer {
          VStack(spacing: 0) {
            if screen == .open {
              targetLine
                .padding(.horizontal, 20)
                .padding(.top, 12)
            }
            if screen == .open {
              RemoteProjectDirectoryBrowser(
                mode: .open,
                machineKey: callKey,
                path: $browsePath,
                isSubmitting: isSubmitting,
                onCancel: { screen = .openChoices },
                onChoose: { rootPath in
                  guard !isSubmitting else { return }
                  Task { await openProject(rootPath: rootPath) }
                }
              )
            } else if case .parentPicker(let target) = screen {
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
            }
            if let actionError {
              InlineProjectNotice(message: actionError, tone: .danger)
                .padding(.horizontal, 20)
                .padding(.bottom, 12)
            }
          }
        } else {
          ScrollView {
            VStack(spacing: 16) {
              switch screen {
              case .chooser:
                projectChooser
              case .openChoices:
                openChoices
              case .chooseComputer(let flow):
                computerChooser(for: flow)
              case .create:
                if !governsAccount { targetLine }
                RemoteProjectCreateForm(
                  name: $createName,
                  parentDir: $createParentDir,
                  publish: governsAccount ? Binding(get: { publishOnCreate }, set: { publishOnCreate = $0; publishEdited = true }) : nil,
                  connected: accountGitHub.state.isConnected,
                  owner: $publishOwner,
                  customRepository: $customRepository,
                  repositoryDescription: $publishDescription,
                  isPrivate: $repositoryPrivate,
                  createdRepositoryVisibility: matchingCreatedRepositoryVisibility,
                  onConnect: { Task { await accountGitHub.connect() } },
                  isSubmitting: isSubmitting,
                  onChooseParent: { screen = .parentPicker(.create) }
                )
              case .clone:
                targetLine
                RemoteProjectCloneForm(
                  machineKey: callKey,
                  tab: $cloneTab,
                  url: $cloneUrl,
                  name: $cloneName,
                  parentDir: $cloneParentDir,
                  onChooseParent: { screen = .parentPicker(.clone) }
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
                  computerName: targetName ?? syncService.workspaceMachineDisplayName,
                  isSubmitting: isSubmitting,
                  onPick: { repo in Task { await addGitHubRepo(repo) } },
                  onAccountConnected: governsAccount ? { gitHubDirect = true } : nil,
                  onCloneURL: {
                    cloneTab = .url
                    screen = .clone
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
              case .open, .parentPicker:
                EmptyView()
              }

              if screen == .create, publishOnCreate, let gitHubApproval {
                ProjectGitHubApprovalCard(
                  approval: gitHubApproval,
                  owner: repositoryOwner,
                  retryTitle: "Create and publish",
                  offersNewRepository: true,
                  isPrivate: repositoryPrivate,
                  onUseExisting: canCreateProject && !isSubmitting
                    ? { Task { await createProject(existingEmptyRepo: true) } } : nil
                )
              }
              if let actionError {
                InlineProjectNotice(message: actionError, tone: .danger)
                if screen == .create, publishOnCreate, offersExistingRepository, gitHubApproval == nil, !mustCheckRepository {
                  Button("Use existing empty repository") {
                    Task { await createProject(existingEmptyRepo: true) }
                  }
                  .buttonStyle(ADEKitButtonStyle(wide: true))
                  .disabled(!canCreateProject || isSubmitting)
                  .accessibilityIdentifier("Project.Create.UseExistingRepository")
                }
              } else if mustCheckRepository {
                InlineProjectNotice(
                  message: "GitHub did not confirm \(repositoryOwner)/\(repositoryName). It may exist. Check for it before you create it again.",
                  tone: .muted
                )
              }
              if mustCheckRepository {
                Button("Check for the repository and finish adding it") {
                  Task { await createProject(checkingGitHub: true) }
                }
                .buttonStyle(ADEKitButtonStyle(wide: true, adaptive: true))
                .disabled(isSubmitting)
                .accessibilityIdentifier("Project.Create.CheckRepository")
              } else if screen == .create, needsVerification,
                        !accountGitHub.state.isConnected
                          || AccountCloudStore.shared.account?.hasSwitchableGitHubHold == true
                          || (AccountCloudStore.shared.account?.freePlan?.github?.oldEnoughAt != nil) {
                GitHubAuthRecoveryControls(
                  forCloudLaunch: true,
                  connectAccessibilityIdentifier: "Project.Create.ConnectGitHub"
                )
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
            }
            .padding(20)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
          }
          .scrollIndicators(.hidden)
          .scrollEdgeEffectStyle(.soft, for: .top)
          .safeAreaInset(edge: .bottom) {
            pinnedBottomAction
          }
        }
      }
      .adeAtmosphericBackground(.sheet)
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      // No bar fill: on the iPhone Duo its edge stops short at the side rail.
      .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
      .modifier(KeepsSheetHeader())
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
          .disabled(isCreating)
        }
      }
    }
    .sensoryFeedback(.selection, trigger: doorSelectionTrigger)
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(isCreating)
    .task(id: targetPhoneKey ?? "primary") {
      await loadDefaultParent()
    }
    .task { await account.loadMachines() }
    .task { await accountGitHub.refreshStatus() }
    // An error is about the names it was shown for.
    .onChange(of: "\(createName)\n\(repositoryOwner)/\(repositoryName)") { _, _ in
      guard screen == .create else { return }
      actionError = nil
      needsVerification = false
      // The approval's own link carries the name.
      gitHubApproval = nil
      offersExistingRepository = false
    }
    // The approval names one owner.
    .onChange(of: publishOwner) { _, _ in gitHubApproval = nil }
    .onChange(of: accountGitHub.state.login, initial: true) { _, login in
      if !publishEdited || login == nil { publishOnCreate = login != nil }
      publishOwner = login ?? ""
      if login != nil, needsVerification {
        actionError = nil
        needsVerification = false
      }
    }
  }

  @ViewBuilder
  private var pinnedBottomAction: some View {
    switch screen {
    case .create:
      ProjectPinnedCTABar {
        Button {
          Task { await createProject() }
        } label: {
          if isSubmitting {
            ProgressView()
              .tint(.white)
          } else {
            Text(governsAccount && publishOnCreate ? "Create and publish" : "Create project")
          }
        }
        .buttonStyle(ProjectPinnedPrimaryButtonStyle())
        .disabled(!canCreateProject || isSubmitting)
      }
    case .clone:
      ProjectPinnedCTABar {
        Button {
          Task { await cloneProject() }
        } label: {
          if isSubmitting {
            ProgressView()
              .tint(.white)
          } else {
            Text("Clone repository")
          }
        }
        .buttonStyle(ProjectPinnedPrimaryButtonStyle())
        .disabled(!canCloneProject || isSubmitting)
      }
    default:
      EmptyView()
    }
  }

  // MARK: Chooser

  private var projectChooser: some View {
    let stackVertically = dynamicTypeSize.isAccessibilitySize
    let sideBySide = !stackVertically && (horizontalSizeClass == .regular || duoLayout.isWide)
    let foldGap: CGFloat = {
      if case .sideBySide(let rect) = duoLayout.fold {
        return max(16, rect.width + 16)
      }
      return 14
    }()

    return Group {
      if sideBySide {
        HStack(alignment: .top, spacing: foldGap) {
          newProjectDoorCard
            .frame(maxWidth: .infinity)
          openProjectDoorCard
            .frame(maxWidth: .infinity)
        }
      } else {
        VStack(spacing: 14) {
          newProjectDoorCard
          openProjectDoorCard
        }
      }
    }
  }

  private var newProjectDoorCard: some View {
    RemoteProjectDoorCard(
      icon: .system("plus"),
      title: "New project",
      subtitle: "Start with a name. Publish to GitHub anytime.",
      enabled: governsAccount || !targets.isEmpty
    ) {
      doorSelectionTrigger += 1
      if governsAccount { screen = .create } else { begin(.create) }
    }
    .modifier(DoorTransitionSourceModifier(id: "door-new", namespace: doorNamespace))
  }

  private var openProjectDoorCard: some View {
    RemoteProjectDoorCard(
      icon: .system("folder"),
      title: "Open project",
      subtitle: "From GitHub, a computer, or a URL.",
      enabled: true
    ) {
      doorSelectionTrigger += 1
      screen = .openChoices
    }
    .modifier(DoorTransitionSourceModifier(id: "door-open", namespace: doorNamespace))
  }

  private var openChoices: some View {
    VStack(spacing: 12) {
      RemoteProjectChoiceCard(
        icon: .asset("ProviderGitHub"),
        title: "From GitHub",
        subtitle: "Choose a repository or enter its address.",
        enabled: governsAccount || !targets.isEmpty
      ) {
        doorSelectionTrigger += 1
        if governsAccount { gitHubDirect = true; screen = .gitHub } else { begin(.gitHub) }
      }
      RemoteProjectChoiceCard(
        icon: .system("folder"),
        title: "From a computer",
        subtitle: targets.isEmpty ? "Connect a computer to browse its folders." : "Choose a folder on a computer.",
        enabled: !targets.isEmpty
      ) {
        doorSelectionTrigger += 1
        begin(.open)
      }
      RemoteProjectChoiceCard(
        icon: .system("link"),
        title: "Clone from a URL",
        subtitle: targets.isEmpty ? "Connect a computer to clone a repository." : "Paste a GitHub address and pick a folder.",
        enabled: !targets.isEmpty
      ) {
        doorSelectionTrigger += 1
        cloneTab = .url
        begin(.clone)
      }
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
          .font(.footnote)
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
          .font(.caption.weight(.semibold))
        Text("On \(targetName)")
          .font(.footnote.weight(.medium))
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
    gitHubApproval = nil
    offersExistingRepository = false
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
    guard case .created(let created) = unfinishedRepository else { return nil }
    return created.isPrivate
  }

  /// The GitHub repository for the new project: the one an earlier try made,
  /// the one a check finds (`checking`), or a new one. A create whose answer
  /// was lost is never sent again before a check. `existingEmptyRepo`: the
  /// empty one the person made on GitHub, never a new one.
  private func projectRepository(
    owner: String, name: String, checking: Bool, existingEmptyRepo: Bool
  ) async throws -> GitHubDirectClient.CreatedProjectRepository {
    let account = accountProjects.activeUserId
    let unfinished = accountProjects.unfinishedRepository(owner: owner, name: name)
    if case .created(let created) = unfinished { return created }
    if checking {
      guard let found = try await GitHubDirectClient.shared.findProjectRepository(owner: owner, name: name) else {
        accountProjects.setUnfinishedRepository(.notFound, owner: owner, name: name, account: account)
        throw AccountProjectsClient.ChangeError(
          status: nil, message: "GitHub does not show \(owner)/\(name). Tap Create and publish to make it."
        )
      }
      accountProjects.setUnfinishedRepository(.created(found), owner: owner, name: name, account: account)
      return found
    }
    guard unfinished != .unconfirmed else {
      throw AccountProjectsClient.ChangeError(status: nil, message: "Check GitHub for \(owner)/\(name) first.")
    }
    if existingEmptyRepo {
      let used = try await GitHubDirectClient.shared.useExistingEmptyRepository(
        owner: owner, name: name, isPrivate: repositoryPrivate
      )
      accountProjects.setUnfinishedRepository(.created(used), owner: owner, name: name, account: account)
      return used
    }
    do {
      let created = try await GitHubDirectClient.shared.createProjectRepository(
        owner: owner,
        name: name,
        description: publishDescription,
        isPrivate: repositoryPrivate
      )
      accountProjects.setUnfinishedRepository(.created(created), owner: owner, name: name, account: account)
      return created
    } catch let error as AccountProjectsClient.ChangeError
      where error.code == GitHubDirectClient.unconfirmedCreateCode
        // The name is taken after a check that did not find it: GitHub had it all along.
        || (unfinished == .notFound && error.status == 422) {
      accountProjects.setUnfinishedRepository(.unconfirmed, owner: owner, name: name, account: account)
      throw error
    }
  }

  /// Makes the project. `checkingGitHub`: look for the repository an
  /// unconfirmed create may have made, and never create another.
  private func createProject(checkingGitHub: Bool = false, existingEmptyRepo: Bool = false) async {
    guard !isSubmitting else { return }
    let name = createName.trimmingCharacters(in: .whitespacesAndNewlines)
    if !governsAccount {
      await runFolderStep(retry: .create) {
        (try await syncService.createMachineProject(name: name, parentDir: createParentDir, onMachine: callKey), nil)
      }
      return
    }
    isSubmitting = true
    actionError = nil
    gitHubApproval = nil
    offersExistingRepository = false
    needsVerification = false
    defer { isSubmitting = false }
    do {
      let project: AccountProject
      if publishOnCreate {
        let owner = repositoryOwner
        let repository = repositoryName
        let account = accountProjects.activeUserId
        let created = try await projectRepository(
          owner: owner, name: repository, checking: checkingGitHub, existingEmptyRepo: existingEmptyRepo
        )
        guard created.isPrivate == repositoryPrivate else {
          let actualLabel = created.isPrivate ? "private" : "public"
          actionError = "\(created.identity.owner)/\(created.identity.name) was already created on GitHub as \(actualLabel). Keep \(actualLabel) to finish adding it, change visibility on GitHub first, or choose a new name."
          return
        }
        project = try await accountProjects.add(created.identity).project
        accountProjects.setUnfinishedRepository(nil, owner: owner, name: repository, account: account)
      } else {
        project = try await accountProjects.createHostedOnce(name: name)
      }
      actionError = nil
      finish(ProjectAddOutcome(kind: .added, name: project.name, accountProject: project))
    } catch {
      let change = error as? AccountProjectsClient.ChangeError
      let code = change?.code
      let mentionsGitHub = change?.message.localizedCaseInsensitiveContains("github") == true
      let isDeviceCreditRefusal = code == "verification_required" && (
        change?.message.localizedCaseInsensitiveContains("already used another account") == true
        || (!mentionsGitHub && AccountCloudStore.shared.account?.freePlan?.state == "refused")
      )
      if (code == "verification_required" && !isDeviceCreditRefusal) || code == "unverified_ip_rate_limited" {
        needsVerification = true
        // Connecting GitHub must not turn this private project into a published one.
        publishEdited = true
      }
      // The approval has its own card; its message holds a bare address.
      gitHubApproval = ProjectGitHubApproval(error)
      // 422: GitHub has a repository with this name.
      offersExistingRepository = publishOnCreate && (existingEmptyRepo || change?.status == 422)
      actionError = gitHubApproval == nil ? changeMessage(error) : existingEmptyRepo ? change?.message : nil
    }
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
    let phoneKey = targetPhoneKey ?? syncService.workspaceMachineKey
    let computerName = targetName ?? syncService.workspaceMachineDisplayName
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
    if let change = error as? AccountProjectsClient.ChangeError {
      if change.code == "verification_required" {
        let account = AccountCloudStore.shared.account
        let mentionsGitHub = change.message.localizedCaseInsensitiveContains("github")
        if change.message.localizedCaseInsensitiveContains("already used another account")
          || (!mentionsGitHub && account?.freePlan?.state == "refused") {
          return cloudPhoneWords(change.message)
            ?? "This computer already used another account's free plan."
        }
        return cloudPhoneWords(change.message)
          ?? account.flatMap(cloudFreeGithubHoldLine)
          ?? "Connect a GitHub account (at least 30 days old) before creating a project."
      }
      if change.code == "unverified_ip_rate_limited" {
        return cloudPhoneWords(change.message)
          ?? "This network has reached its limit for unverified accounts. Connect a GitHub account (at least 30 days old) to continue."
      }
      // Only sanitize server-originated responses; keep locally built GitHub/repo validation errors intact.
      if change.status != nil {
        return cloudPhoneWords(change.message) ?? "\(Brand.name) couldn't complete that right now."
      }
      return change.message
    }
    return SyncUserFacingError.message(for: error)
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

private struct DoorTransitionSourceModifier: ViewModifier {
  let id: String
  let namespace: Namespace.ID

  @ViewBuilder
  func body(content: Content) -> some View {
    if #available(iOS 18, *) {
      content.matchedTransitionSource(id: id, in: namespace)
    } else {
      content
    }
  }
}

struct RemoteProjectSuccessView: View {
  let title: String
  let detail: String?
  let notice: String?
  let canOpen: Bool
  var openTitle = "Open"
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
            .font(projectTextIsPath(detail) ? .system(.caption, design: .monospaced) : .subheadline)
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
          Button(openTitle, action: onOpen)
            .buttonStyle(ProjectPrimaryButtonStyle())
        }
      }
    }
    .padding(24)
    .frame(maxWidth: .infinity)
    .background(ADEColor.cardBackground.opacity(0.72), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .stroke(ADEColor.success.opacity(0.38), lineWidth: 1)
    )
  }
}

/// Keeps the title and Close in place. Without it, the iPhone Duo hides the bar
/// for the keyboard and does not show it again when the keyboard closes.
struct KeepsSheetHeader: ViewModifier {
  func body(content: Content) -> some View {
    #if compiler(>=6.4)
    if #available(iOS 27.0, *) {
      content.toolbarMinimizationBehavior(.never, for: .navigationBar)
    } else {
      content
    }
    #else
    content
    #endif
  }
}
