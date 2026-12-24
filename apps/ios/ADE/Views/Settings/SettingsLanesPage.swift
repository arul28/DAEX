import OSLog
import SwiftUI

private let settingsLanesLog = Logger(subsystem: "com.ade.ios", category: "SettingsLanes")

/// Settings › Lanes: how new lanes start in the active project, as the
/// desktop's Lanes › New lanes view has it (`NewLaneSettingsSection.tsx`,
/// `LaneTemplatesSection.tsx`): where a new lane's branch starts and what it
/// is called, then the template that sets it up. Read with
/// `lanes.getNewLaneDefaults` / `lanes.listTemplates` /
/// `lanes.getDefaultTemplate`, written with `lanes.setNewLaneDefaults` and
/// `lanes.setDefaultTemplate`, so the New lane sheet, Auto-create lane and the
/// desktop all start from the same choice. The lanes themselves stay in the
/// Lanes tab; templates are written on the computer.
struct SettingsLanesPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared

  /// What this page last read, kept in `ScreenMemory` per computer and
  /// project, so its rows open in place.
  private struct Known {
    var defaults: NewLaneDefaultsSnapshot?
    var templates: [LaneTemplate]?
    var defaultTemplateId: String?
    var branchListLaneId: String?
  }

  /// The same for the account's PR settings, per account and repository.
  private struct KnownPr {
    var deeplinkFooter = true
    var transcriptGists = false
    var autoMapByBranch = true
    var pollIntervalSeconds = 60
  }

  @State private var defaults: NewLaneDefaultsSnapshot?
  @State private var defaultsError: String?
  @State private var savingStart = false
  @State private var branchPickerPresented = false

  @State private var customPattern = false
  @State private var patternDraft = ""
  @State private var patternError: String?
  @State private var savingPattern = false

  @State private var templates: [LaneTemplate]?
  @State private var templatesError: String?
  @State private var defaultTemplateId: String?
  @State private var savingTemplate = false
  @State private var templateDraft: LaneTemplateDraft?

  // Account-synced PR settings (`prs.deeplinkFooter` on `all`; repo-scoped
  // `prs.transcriptGists`, `prs.pollIntervalSeconds`, `prs.autoMapByBranch` on `repoKey`).
  @State private var prSettingsLoaded = false
  @State private var prSettingsError: String?
  @State private var prDeeplinkFooter = true
  @State private var prTranscriptGists = false
  @State private var prAutoMapByBranch = true
  @State private var prPollIntervalSeconds = 60
  @State private var savingPrSetting = false
  @State private var prScopeGeneration = 0
  /// Counts saves: a read that was out while one started is older than what
  /// the person chose.
  @State private var prWrites = 0
  /// The account and repository the PR settings belong to (`prLoadTaskKey`).
  @State private var prLoadedKey: String

  struct LaneTemplateDraft: Identifiable {
    let id: String
    var name: String
    var description: String
    var setupCommands: [String]
    let existing: LaneTemplate?
    var isNew: Bool { existing == nil }
  }

  /// The primary lane's checkout lists the branches a lane can start from.
  @State private var branchListLaneId: String?
  @State private var toast: ADEToastMessage?
  /// The project the page's values were read from, and its computer with it
  /// (`settingsScope`).
  @State private var loadedProjectId: String?
  @State private var loadedScope: String
  /// Bumped on a project change, so a save started for the old project
  /// neither changes the new project's rows nor holds them.
  @State private var projectGeneration = 0

  init(syncService: SyncService) {
    self.syncService = syncService
    let scope = syncService.settingsScope
    let known = Self.known(scope)
    _loadedScope = State(initialValue: scope)
    _loadedProjectId = State(initialValue: syncService.activeProjectId)
    _defaults = State(initialValue: known.defaults)
    _patternDraft = State(initialValue: known.defaults.map(Self.pattern) ?? "")
    _templates = State(initialValue: known.templates)
    _defaultTemplateId = State(initialValue: known.defaultTemplateId)
    _branchListLaneId = State(initialValue: known.branchListLaneId)

    let prKey = Self.prKey(AccountService.shared, syncService)
    let knownPr = Self.knownPr(prKey)
    let pr = knownPr ?? KnownPr()
    _prLoadedKey = State(initialValue: prKey)
    _prSettingsLoaded = State(initialValue: knownPr != nil)
    _prDeeplinkFooter = State(initialValue: pr.deeplinkFooter)
    _prTranscriptGists = State(initialValue: pr.transcriptGists)
    _prAutoMapByBranch = State(initialValue: pr.autoMapByBranch)
    _prPollIntervalSeconds = State(initialValue: pr.pollIntervalSeconds)
  }

  private static func known(_ scope: String) -> Known {
    ScreenMemory.shared.value("settings-lanes", scope: scope) ?? Known()
  }

  private static func knownPr(_ key: String) -> KnownPr? {
    ScreenMemory.shared.value("settings-lanes-pr", scope: key)
  }

  private static func pattern(_ snapshot: NewLaneDefaultsSnapshot) -> String {
    snapshot.defaults.branchPattern ?? legacyPattern
  }

  private func remember() {
    guard loadedScope == syncService.settingsScope else { return }
    ScreenMemory.shared.store(
      Known(
        defaults: defaults,
        templates: templates,
        defaultTemplateId: defaultTemplateId,
        branchListLaneId: branchListLaneId
      ),
      "settings-lanes",
      scope: loadedScope
    )
  }

  private func rememberPr() {
    guard prSettingsLoaded, prLoadedKey == prLoadTaskKey else { return }
    ScreenMemory.shared.store(
      KnownPr(
        deeplinkFooter: prDeeplinkFooter,
        transcriptGists: prTranscriptGists,
        autoMapByBranch: prAutoMapByBranch,
        pollIntervalSeconds: prPollIntervalSeconds
      ),
      "settings-lanes-pr",
      scope: prLoadedKey
    )
  }

  /// For drawing: a link that only dials again after a return to the app
  /// keeps the page as it was.
  private var showsConnected: Bool { syncService.presentedLink.showsLive }
  private var connected: Bool { syncService.connectionState == .connected }
  private var machine: String { syncService.machineDisplayName }

  var body: some View {
    ADESettingsPage(route: .lanes) {
      if !showsConnected {
        ADESettingsNotice(message: SettingsPageCopy.connectMachine)
      } else if syncService.activeProjectId == nil {
        ADESettingsNotice(message: SettingsPageCopy.openProject, tone: .neutral)
      } else {
        newLanesSection
        templateSection
        if account.isSignedIn {
          pullRequestsSection
        }
      }
    }
    .sheet(item: $templateDraft) { draft in
      SettingsLaneTemplateEditorSheet(
        draft: draft,
        canDelete: !draft.isNew && syncService.supportsRemoteAction("lanes.deleteTemplate"),
        onSave: { updated in await commitSaveTemplate(updated) },
        onDelete: { id in await commitDeleteTemplate(id) }
      )
    }
    .navigationDestination(isPresented: $branchPickerPresented) {
      SettingsLaneBranchPicker(
        syncService: syncService,
        laneId: branchListLaneId,
        selected: defaults?.defaults.start.from == .branch ? plainLaneStartBranch(defaults?.defaults.start.branch) : nil
      ) { branch in
        guard let start = defaults?.defaults.start else { return }
        saveStart(LaneStart(from: .branch, branch: branch, on: start.on))
      }
    }
    .adeToast($toast)
    .task(id: "\(connected):\(syncService.activeProjectId ?? "-")") {
      guard connected, let projectId = syncService.activeProjectId else { return }
      let scope = syncService.settingsScope
      if loadedScope != scope {
        // Another project's defaults must never show, or save, under this one.
        let known = Self.known(scope)
        defaults = known.defaults
        defaultsError = nil
        templates = known.templates
        templatesError = nil
        defaultTemplateId = known.defaultTemplateId
        branchListLaneId = known.branchListLaneId
        customPattern = false
        patternDraft = known.defaults.map(Self.pattern) ?? ""
        patternError = nil
        savingStart = false
        savingPattern = false
        savingTemplate = false
        projectGeneration += 1
        loadedProjectId = projectId
        loadedScope = scope
      }
      await load(projectId)
      remember()
    }
    .onDisappear { remember() }
  }

  // MARK: - New lanes

  private var canWriteDefaults: Bool { syncService.supportsRemoteAction("lanes.setNewLaneDefaults") }

  /// Who the setting follows: the account for this repository, or one computer.
  private func scopeHint(_ snapshot: NewLaneDefaultsSnapshot) -> String {
    let uses = "Auto-create lane and ade lanes create use these. You can change both when you make a lane."
    guard let scope = snapshot.scope else { return uses }
    if scope.kind == "account-repo" {
      let repo = scope.repo.map { $0.replacingOccurrences(of: "github.com/", with: "") }
      return uses + " Saved to your account" + (repo.map { " for \($0)" } ?? "") + "."
    }
    return uses + " They're saved on \(machine) only: the project has no Git remote, or \(machine) isn't signed in."
  }

  @ViewBuilder
  private var newLanesSection: some View {
    if !syncService.supportsRemoteAction("lanes.getNewLaneDefaults") {
      ADESettingsSection("New lanes", symbol: "plus.square.on.square", tint: .green) {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      }
    } else if let defaults {
      ADESettingsSection("New lanes", hint: scopeHint(defaults), symbol: "plus.square.on.square", tint: .green) {
        if !canWriteDefaults {
          ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
        }
        ADESettingsRows {
          startFromRow(defaults)
          if defaults.defaults.start.from == .branch {
            ADESettingsActionRow(
              title: "Branch: \(plainLaneStartBranch(defaults.defaults.start.branch))",
              symbol: "arrow.triangle.branch",
              disabled: !canWriteDefaults || savingStart
            ) {
              branchPickerPresented = true
            }
          }
          onRow(defaults)
          branchNamesRows(defaults)
        }
      }
    } else if let defaultsError {
      ADESettingsSection("New lanes", symbol: "plus.square.on.square", tint: .green) {
        ADESettingsNotice(
          message: "\(Brand.name) couldn't read this project's new-lane settings on \(machine). \(defaultsError)",
          actionTitle: "Try again",
          action: { Task { if let id = syncService.activeProjectId { await loadDefaults(id) } } }
        )
      }
    } else {
      ADESettingsSection("New lanes", symbol: "plus.square.on.square", tint: .green) {
        ADESettingsRows {
          ADESettingsLoadingRow()
        }
      }
    }
  }

  /// The branch the saved start points at: the default branch, the primary
  /// lane's branch, or the one picked.
  private func sourceBranch(_ snapshot: NewLaneDefaultsSnapshot) -> String {
    let start = snapshot.defaults.start
    switch start.from {
    case .default: return plainLaneStartBranch(snapshot.defaultBranch)
    case .primary: return plainLaneStartBranch(snapshot.primaryBranch)
    case .branch: return plainLaneStartBranch(start.branch)
    }
  }

  private func startFromRow(_ snapshot: NewLaneDefaultsSnapshot) -> some View {
    let start = snapshot.defaults.start
    let source = sourceBranch(snapshot)
    let defaultBranch = plainLaneStartBranch(snapshot.defaultBranch)
    let primaryBranch = plainLaneStartBranch(snapshot.primaryBranch)
    let current: String = {
      switch start.from {
      case .default: return "Default branch"
      case .primary: return "Main checkout's branch"
      case .branch: return "A specific branch"
      }
    }()
    return ADESettingsRow(
      title: "Start from",
      hint: source.isEmpty
        ? "Main checkout has no branch checked out. New lanes can't start from it until it's on a branch."
        : laneStartSentence(start.on, sourceBranch: source, subject: "New lanes")
    ) {
      ADEMenu {
        Picker("Start from", selection: Binding(
          get: { start.from },
          set: { from in
            switch from {
            case .branch:
              branchPickerPresented = true
            case .default, .primary:
              saveStart(LaneStart(from: from, on: start.on))
            }
          }
        )) {
          Text(defaultBranch.isEmpty ? "Default branch" : "Default branch (\(defaultBranch))")
            .tag(LaneStart.From.default)
          Text(primaryBranch.isEmpty ? "Main checkout's branch" : "Main checkout's branch (\(primaryBranch))")
            .tag(LaneStart.From.primary)
          Text("A specific branch…")
            .tag(LaneStart.From.branch)
        }
      } label: {
        ADESettingsMenuLabel(text: current)
      }
      .disabled(!canWriteDefaults || savingStart)
    }
  }

  private func onRow(_ snapshot: NewLaneDefaultsSnapshot) -> some View {
    let start = snapshot.defaults.start
    return VStack(alignment: .leading, spacing: 8) {
      Text("On")
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textPrimary)
      // A saved default never copies uncommitted work (desktop
      // `LaneStartOnSwitch`): only Remote or Local, and an older saved
      // `uncommitted` reads as Local.
      ADEKitSegmented(
        selection: Binding(
          get: { start.on == .uncommitted ? .local : start.on },
          set: { on in
            var next = start
            next.on = on
            saveStart(next)
          }
        ),
        options: [LaneStart.On.remote, .local].map { (value: $0, title: $0.title) }
      )
      .disabled(!canWriteDefaults || savingStart)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  // MARK: - Branch names

  private static let defaultPattern = "daex/{slug}"
  /// The default before the rename, still a choice; hosts from before patterns name branches this way.
  private static let legacyPattern = "ade/{slug}"
  private static let customTag = "__custom__"

  /// The patterns most projects want; anything else is "Custom".
  private func patternPresets(user: String?) -> [(value: String, label: String)] {
    var presets: [(value: String, label: String)] = [(Self.defaultPattern, "daex/ prefix"), (Self.legacyPattern, "ade/ prefix")]
    if let user, !user.isEmpty { presets.append(("{user}/{slug}", "Your name (\(user)/)")) }
    presets.append(("{slug}", "No prefix"))
    return presets
  }

  @ViewBuilder
  private func branchNamesRows(_ snapshot: NewLaneDefaultsSnapshot) -> some View {
    let user = snapshot.branchUser
    let saved = snapshot.defaults.branchPattern ?? Self.legacyPattern
    let presets = patternPresets(user: user)
    // An older brain answers without `branchPrefix` and ignores a saved pattern.
    let supported = snapshot.branchPrefix != nil && canWriteDefaults
    let savedPreset = presets.first(where: { $0.value == saved })
    let showsCustom = customPattern || savedPreset == nil
    let shown = showsCustom ? patternDraft.trimmingCharacters(in: .whitespaces) : saved
    let problem = laneBranchPatternProblem(shown)
    ADESettingsRow(
      title: "Branch names",
      hint: snapshot.branchPrefix == nil
        ? "The machine that owns this project needs a newer \(Brand.name) to change branch names."
        : patternError ?? problem ?? "“Fix login bug” becomes \(laneBranchPatternExample(shown, user: user, vars: snapshot.defaults.branchVars))"
    ) {
      ADEMenu {
        Picker("Branch names", selection: Binding(
          get: { showsCustom ? Self.customTag : saved },
          set: { value in
            patternError = nil
            if value == Self.customTag {
              patternDraft = saved
              customPattern = true
            } else {
              customPattern = false
              savePattern(value)
            }
          }
        )) {
          ForEach(presets, id: \.value) { preset in
            Text(preset.label).tag(preset.value)
          }
          Text("Custom…").tag(Self.customTag)
        }
      } label: {
        ADESettingsMenuLabel(text: showsCustom ? "Custom" : savedPreset?.label ?? saved)
      }
      .disabled(!supported || savingPattern)
    }
    if supported && showsCustom {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          TextField(Self.defaultPattern, text: $patternDraft)
            .font(.adeMono(13))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.done)
            .onSubmit { savePattern(patternDraft.trimmingCharacters(in: .whitespaces)) }
            .disabled(savingPattern)
          Button("Save") { savePattern(patternDraft.trimmingCharacters(in: .whitespaces)) }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(savingPattern || problem != nil || shown == saved)
        }
        Text("{slug} is the lane name · {user} is your git name · Add any {name} for your own variables; set them up on the desktop.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
    }
  }

  // MARK: - Template

  private var canSaveTemplates: Bool { syncService.supportsRemoteAction("lanes.saveTemplate") }

  private var newTemplateRow: some View {
    ADESettingsActionRow(title: "New template", symbol: "plus") {
      templateDraft = LaneTemplateDraft(
        id: "tpl-\(UUID().uuidString.prefix(8).lowercased())",
        name: "",
        description: "",
        setupCommands: [],
        existing: nil
      )
    }
  }

  private var templateSection: some View {
    ADESettingsSection("Templates", hint: "Set up new lanes the same way: copy files in, install packages, run a script.", symbol: "doc.on.doc", tint: .blue) {
      if !syncService.supportsRemoteAction("lanes.listTemplates") {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      } else if let templates {
        ADESettingsRows {
          if templates.isEmpty {
            ADESettingsRow(
              "No templates yet",
              hint: "A template says which files get copied in, what gets installed, and what script runs."
            )
          } else {
            // The picker and the templates it picks from, in one panel: two
            // left a gap between a choice and the list it reads from.
            defaultTemplateRow(templates)
            ForEach(templates) { template in
              if canSaveTemplates {
                Button {
                  templateDraft = LaneTemplateDraft(
                    id: template.id,
                    name: template.name,
                    description: template.description ?? "",
                    setupCommands: template.setupScriptCommands,
                    existing: template
                  )
                } label: {
                  ADESettingsRow(title: template.name, hint: template.description, symbol: "doc.on.doc", tint: .blue) {
                    HStack(spacing: 6) {
                      if template.id == defaultTemplateId {
                        ADEKitTag(text: "Default")
                      }
                      ADESettingsChevron()
                    }
                  }
                }
                .buttonStyle(ADEKitRowButtonStyle())
              } else {
                ADESettingsRow(title: template.name, hint: template.description, symbol: "doc.on.doc", tint: .blue) {
                  if template.id == defaultTemplateId {
                    ADEKitTag(text: "Default")
                  }
                }
              }
            }
          }
          if canSaveTemplates {
            newTemplateRow
          }
        }
      } else if let templatesError {
        ADESettingsNotice(
          message: "Couldn't read the templates on \(machine). \(templatesError)",
          actionTitle: "Try again",
          action: { Task { if let id = syncService.activeProjectId { await loadTemplates(id) } } }
        )
      } else {
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading templates…")
        }
      }
    }
  }

  private func commitSaveTemplate(_ draft: LaneTemplateDraft) async -> String? {
    guard let projectId = syncService.activeProjectId else { return "No active project." }
    do {
      _ = try await syncService.saveLaneTemplate(
        existing: draft.existing,
        id: draft.id,
        name: draft.name,
        description: draft.description,
        setupCommands: draft.setupCommands
      )
      await loadTemplates(projectId)
      toast = ADEToastMessage(text: draft.isNew ? "Template created" : "Template saved")
      return nil
    } catch {
      return SyncUserFacingError.message(for: error)
    }
  }

  private func commitDeleteTemplate(_ templateId: String) async -> String? {
    guard let projectId = syncService.activeProjectId else { return "No active project." }
    do {
      _ = try await syncService.deleteLaneTemplate(templateId)
      await loadTemplates(projectId)
      toast = ADEToastMessage(text: "Template deleted")
      return nil
    } catch {
      return SyncUserFacingError.message(for: error)
    }
  }

  // MARK: - Pull requests (account-synced `prs.*`)

  private static let prIntervalChoices: [(seconds: Int, label: String)] = [
    (30, "30 seconds"),
    (60, "1 minute"),
    (120, "2 minutes"),
    (300, "5 minutes"),
  ]

  /// Repository scope for per-repo PR settings (`prs.transcriptGists`,
  /// `prs.autoMapByBranch`, `prs.pollIntervalSeconds`), matching
  /// `projectConfigAccountKeys.ts`. `prs.deeplinkFooter` lives on `"all"`.
  private var prRepoScope: String? { Self.prRepoScope(syncService) }

  private static func prRepoScope(_ syncService: SyncService) -> String? {
    guard let project = syncService.activeProject else { return nil }
    return AccountProjectIdentity(folder: project)?.repoKey
  }

  private var prLoadTaskKey: String { Self.prKey(account, syncService) }

  private static func prKey(_ account: AccountService, _ syncService: SyncService) -> String {
    "\(account.identity?.userId ?? "-"):\(syncService.activeProjectId ?? "-"):\(prRepoScope(syncService) ?? "-")"
  }

  private func prBoolBinding(
    scope: String,
    key: String,
    get: @escaping () -> Bool,
    set: @escaping (Bool) -> Void
  ) -> Binding<Bool> {
    Binding(
      get: get,
      set: { value in
        savePrSetting(scope: scope, key: key, value: value) { set(value) } revert: { set(!value) }
      }
    )
  }

  private var pullRequestsSection: some View {
    ADESettingsSection(
      "Pull requests",
      hint: prRepoScope == nil
        ? "Account default across your computers."
        : "Synced across your account for this repository.",
      symbol: "arrow.triangle.pull",
      tint: .violet
    ) {
      if let prSettingsError {
        ADESettingsNotice(
          message: prSettingsError,
          actionTitle: "Try again",
          action: { Task { await loadPrSettings() } }
        )
      } else if !prSettingsLoaded {
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading PR settings…")
        }
      } else {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Include \(Brand.name) link in PRs",
            hint: "Adds a deep link back to the lane in PR descriptions",
            isOn: prBoolBinding(scope: "all", key: "prs.deeplinkFooter", get: { prDeeplinkFooter }, set: { prDeeplinkFooter = $0 }),
            disabled: savingPrSetting
          )
          if let repoScope = prRepoScope {
            ADESettingsToggleRow(
              title: "Attach chat transcripts",
              hint: "Publish a secret gist linked in the PR body — anyone with the link can read it",
              isOn: prBoolBinding(scope: repoScope, key: "prs.transcriptGists", get: { prTranscriptGists }, set: { prTranscriptGists = $0 }),
              disabled: savingPrSetting
            )
            ADESettingsToggleRow(
              title: "Auto-match PRs by branch",
              hint: "Link lanes automatically when a PR opens on their branch",
              isOn: prBoolBinding(scope: repoScope, key: "prs.autoMapByBranch", get: { prAutoMapByBranch }, set: { prAutoMapByBranch = $0 }),
              disabled: savingPrSetting
            )
            ADESettingsRow(title: "Check for PR updates", hint: "How often computers poll GitHub checks") {
              ADEMenu {
                ForEach(Self.prIntervalChoices, id: \.seconds) { choice in
                  Button {
                    let previous = prPollIntervalSeconds
                    savePrSetting(scope: repoScope, key: "prs.pollIntervalSeconds", value: choice.seconds) {
                      prPollIntervalSeconds = choice.seconds
                    } revert: {
                      prPollIntervalSeconds = previous
                    }
                  } label: {
                    if prPollIntervalSeconds == choice.seconds {
                      Label(choice.label, systemImage: "checkmark")
                    } else {
                      Text(choice.label)
                    }
                  }
                }
              } label: {
                ADESettingsMenuLabel(
                  text: Self.prIntervalChoices.first(where: { $0.seconds == prPollIntervalSeconds })?.label ?? "\(prPollIntervalSeconds)s"
                )
              }
              .disabled(savingPrSetting)
            }
          }
        }
      }
    }
    .task(id: prLoadTaskKey) {
      await loadPrSettings()
    }
  }

  private func loadPrSettings() async {
    guard account.isSignedIn, let userId = account.identity?.userId else { return }
    let projectId = syncService.activeProjectId
    let repoScope = prRepoScope
    let key = prLoadTaskKey
    if prLoadedKey != key {
      prScopeGeneration &+= 1
      savingPrSetting = false
      let known = Self.knownPr(key)
      show(known ?? KnownPr())
      prSettingsLoaded = known != nil
      prLoadedKey = key
    }
    let gen = prScopeGeneration
    let writes = prWrites
    let wasSaving = savingPrSetting
    prSettingsError = nil
    let client = AccountSettingsClient()
    do {
      async let allValues = client.readAll(scope: "all")
      async let repoValues: [String: Any] = repoScope != nil ? client.readAll(scope: repoScope!) : [:]
      let (all, repo) = try await (allValues, repoValues)
      guard prScopeGeneration == gen, account.identity?.userId == userId, syncService.activeProjectId == projectId else { return }
      guard !wasSaving, prWrites == writes else { return }
      var read = KnownPr()
      if let on = all["prs.deeplinkFooter"] as? Bool { read.deeplinkFooter = on }
      if let on = repo["prs.transcriptGists"] as? Bool { read.transcriptGists = on }
      if let on = repo["prs.autoMapByBranch"] as? Bool { read.autoMapByBranch = on }
      if let seconds = repo["prs.pollIntervalSeconds"] as? Int, seconds > 0 { read.pollIntervalSeconds = seconds }
      show(read)
      prSettingsLoaded = true
      rememberPr()
    } catch {
      guard prScopeGeneration == gen, account.identity?.userId == userId, syncService.activeProjectId == projectId else { return }
      settingsLanesLog.notice("pr_settings.load_failed error=\(error.localizedDescription, privacy: .public)")
      // Settings read before stay on screen; each switch saves only its own key.
      if !prSettingsLoaded { prSettingsError = error.localizedDescription }
    }
  }

  private func show(_ pr: KnownPr) {
    prDeeplinkFooter = pr.deeplinkFooter
    prTranscriptGists = pr.transcriptGists
    prAutoMapByBranch = pr.autoMapByBranch
    prPollIntervalSeconds = pr.pollIntervalSeconds
  }

  private func savePrSetting(scope: String, key: String, value: Any, apply: @escaping () -> Void, revert: @escaping () -> Void) {
    guard !savingPrSetting else { return }
    let gen = prScopeGeneration
    apply()
    savingPrSetting = true
    prWrites &+= 1
    Task {
      defer {
        if prScopeGeneration == gen { savingPrSetting = false }
      }
      do {
        try await AccountSettingsClient().write(scope: scope, key: key, value: value)
        if prScopeGeneration == gen { rememberPr() }
      } catch {
        settingsLanesLog.notice("pr_settings.save_failed key=\(key, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
        guard prScopeGeneration == gen else { return }
        revert()
        toast = ADEToastMessage(text: "Couldn't save PR setting", kind: .failure)
      }
    }
  }

  @ViewBuilder
  private func defaultTemplateRow(_ templates: [LaneTemplate]) -> some View {
    let current = templates.first(where: { $0.id == defaultTemplateId })?.name ?? "None"
    let hint = "Auto-create lane too. You can pick another when you make a lane."
    if syncService.supportsRemoteAction("lanes.setDefaultTemplate") {
      ADESettingsRow(title: "New lanes use", hint: hint) {
        ADEMenu {
          Picker("New lanes use", selection: Binding(
            get: { defaultTemplateId ?? "" },
            set: { saveDefaultTemplate($0.isEmpty ? nil : $0) }
          )) {
            Text("None").tag("")
            ForEach(templates) { template in
              Text(template.name).tag(template.id)
            }
          }
        } label: {
          ADESettingsMenuLabel(text: current)
        }
        .disabled(savingTemplate)
      }
    } else {
      ADESettingsValueRow(title: "New lanes use", value: current)
    }
  }

  // MARK: - Loading

  /// Each read is dropped when the project changed while it was out; the new
  /// project's load owns the page.
  private func load(_ projectId: String) async {
    async let defaultsRead: Void = loadDefaults(projectId)
    async let templatesRead: Void = loadTemplates(projectId)
    async let branchLaneRead: Void = loadBranchListLane(projectId)
    _ = await (defaultsRead, templatesRead, branchLaneRead)
  }

  private func loadBranchListLane(_ projectId: String) async {
    guard let lanes = try? await syncService.fetchLanes(), syncService.activeProjectId == projectId else { return }
    branchListLaneId = lanes.first(where: { $0.laneType == "primary" && $0.archivedAt == nil })?.id
      ?? lanes.first(where: { $0.archivedAt == nil })?.id
  }

  private func loadDefaults(_ projectId: String) async {
    guard syncService.supportsRemoteAction("lanes.getNewLaneDefaults") else { return }
    defaultsError = nil
    do {
      let snapshot = try await syncService.loadNewLaneDefaults(disconnectOnTimeout: false).withSharedBranchNames
      guard syncService.activeProjectId == projectId else { return }
      // A save in flight keeps what the person just picked.
      if !savingStart && !savingPattern {
        defaults = snapshot
        if !customPattern { patternDraft = Self.pattern(snapshot) }
      }
    } catch {
      guard syncService.activeProjectId == projectId else { return }
      settingsLanesLog.warning("New lane defaults read failed: \(error.localizedDescription, privacy: .public)")
      if defaults == nil { defaultsError = SyncUserFacingError.message(for: error) }
    }
  }

  private func loadTemplates(_ projectId: String) async {
    guard syncService.supportsRemoteAction("lanes.listTemplates") else { return }
    templatesError = nil
    do {
      // The list waits for its default, so the picker never says "None" first.
      async let defaultRead = readDefaultTemplateId()
      let loaded = try await syncService.fetchLaneTemplates(disconnectOnTimeout: false)
      let defaultId = await defaultRead
      guard syncService.activeProjectId == projectId else { return }
      templates = loaded
      // A failed read keeps the default shown so far.
      if let defaultId, !savingTemplate { defaultTemplateId = defaultId.id }
    } catch {
      guard syncService.activeProjectId == projectId else { return }
      settingsLanesLog.warning("Lane templates read failed: \(error.localizedDescription, privacy: .public)")
      if templates == nil { templatesError = SyncUserFacingError.message(for: error) }
    }
  }

  private struct DefaultTemplateRead {
    /// Nil is an answer: "None".
    var id: String?
  }

  /// Nil when the read failed.
  private func readDefaultTemplateId() async -> DefaultTemplateRead? {
    do {
      return DefaultTemplateRead(id: try await syncService.fetchDefaultLaneTemplateId(disconnectOnTimeout: false))
    } catch {
      settingsLanesLog.warning("Default lane template read failed: \(error.localizedDescription, privacy: .public)")
      return nil
    }
  }

  // MARK: - Saving

  /// Optimistic: the row shows the new start at once and goes back if the
  /// machine refuses it. Only the start is sent; the brain keeps the rest.
  private func saveStart(_ requested: LaneStart) {
    var next = requested
    if next.on == .uncommitted { next.on = .local }
    guard let previous = defaults?.defaults.start, previous != next, !savingStart else { return }
    defaults?.defaults.start = next
    savingStart = true
    let generation = projectGeneration
    Task {
      let message = await SettingsPageCopy.commit(
        failure: "Couldn't save where new lanes start.",
        on: machine,
        revert: { _ in if generation == projectGeneration { defaults?.defaults.start = previous } }
      ) {
        try await syncService.saveNewLaneDefaults(start: next)
      }
      guard generation == projectGeneration else { return }
      savingStart = false
      toast = message ?? toast
    }
  }

  private func savePattern(_ pattern: String) {
    guard let snapshot = defaults, !savingPattern else { return }
    let previous = snapshot.defaults.branchPattern
    guard pattern != (previous ?? Self.legacyPattern) else {
      customPattern = false
      return
    }
    if let problem = laneBranchPatternProblem(pattern) {
      patternError = problem
      return
    }
    defaults?.defaults.branchPattern = pattern
    savingPattern = true
    let generation = projectGeneration
    let projectId = loadedProjectId
    Task {
      var failed = false
      let message = await SettingsPageCopy.commit(
        failure: "Couldn't save branch names.",
        on: machine,
        revert: { reason in
          failed = true
          guard generation == projectGeneration else { return }
          defaults?.defaults.branchPattern = previous
          patternError = reason
        }
      ) {
        try await syncService.saveNewLaneDefaults(branchPattern: pattern)
      }
      guard generation == projectGeneration else { return }
      savingPattern = false
      toast = message ?? toast
      guard !failed else { return }
      patternError = nil
      customPattern = false
      // The machine fills `{user}` into the prefix it reports; read it back
      // once this save no longer holds the row.
      if let projectId { await loadDefaults(projectId) }
    }
  }

  private func saveDefaultTemplate(_ templateId: String?) {
    guard templateId != defaultTemplateId, !savingTemplate else { return }
    let previous = defaultTemplateId
    defaultTemplateId = templateId
    savingTemplate = true
    let generation = projectGeneration
    Task {
      var failed = false
      let message = await SettingsPageCopy.commit(
        failure: "Couldn't change the template.",
        on: machine,
        revert: { _ in
          failed = true
          if generation == projectGeneration { defaultTemplateId = previous }
        }
      ) {
        try await syncService.setDefaultLaneTemplate(templateId)
      }
      guard generation == projectGeneration else { return }
      savingTemplate = false
      toast = message ?? toast
      if !failed { defaults?.defaults.templateId = templateId }
    }
  }
}

// MARK: - Branch picker

/// Every branch a new lane can start from, once each: local branches, then
/// remote branches with no local copy (as the New lane sheet lists them).
private struct SettingsLaneBranchPicker: View {
  let syncService: SyncService
  let laneId: String?
  let selected: String?
  let onPick: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var branches: [GitBranchSummary]?
  @State private var loadError: String?
  @State private var query = ""

  private struct Item: Identifiable {
    let id: String
    let isRemote: Bool
  }

  private var items: [Item] {
    let result = laneStartBranchChoices(branches ?? []).map { Item(id: $0.name, isRemote: $0.branch.isRemote) }
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? result : result.filter { $0.id.localizedCaseInsensitiveContains(trimmed) }
  }

  var body: some View {
    ADESettingsPage(title: "Start from") {
      if laneId == nil {
        ADESettingsNotice(message: "No lane in this project can list branches yet. Open the Lanes tab and try again.")
      } else if let loadError {
        ADESettingsNotice(message: loadError, actionTitle: "Try again", action: { Task { await load() } })
      } else if branches == nil {
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading branches…")
        }
      } else {
        ADESettingsSection("Branches", hint: "New lanes branch off the one you pick.", symbol: "arrow.triangle.branch", tint: .accent) {
          if (branches?.count ?? 0) > 6 {
            TextField("Search branches", text: $query)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .padding(.horizontal, ADEKit.inset)
              .frame(minHeight: 44)
              .adeKitCard(padding: nil)
          }
          ADESettingsRows {
            if items.isEmpty {
              ADESettingsRow(branches?.isEmpty == true ? "No branches found." : "No branches match.")
            }
            ForEach(items) { item in
              Button {
                onPick(item.id)
                dismiss()
              } label: {
                ADESettingsRow(
                  title: item.id,
                  hint: item.isRemote ? "Remote only" : nil,
                  symbol: item.isRemote ? "cloud" : "arrow.triangle.branch"
                ) {
                  if item.id == selected {
                    Image(systemName: "checkmark")
                      .font(.system(size: 13, weight: .semibold))
                      .foregroundStyle(ADEColor.accent)
                  }
                }
              }
              .buttonStyle(ADEKitRowButtonStyle())
            }
          }
        }
      }
    }
    .task { await load() }
  }

  private func load() async {
    guard let laneId else { return }
    loadError = nil
    do {
      branches = try await syncService.listBranches(laneId: laneId)
    } catch {
      loadError = "Couldn't list the branches. \(SyncUserFacingError.message(for: error))"
    }
  }
}

private struct SettingsLaneTemplateEditorSheet: View {
  let initial: SettingsLanesPage.LaneTemplateDraft
  let canDelete: Bool
  let onSave: (SettingsLanesPage.LaneTemplateDraft) async -> String?
  let onDelete: (String) async -> String?

  private struct CommandRow: Identifiable {
    let id = UUID()
    var text: String
  }

  @Environment(\.dismiss) private var dismiss
  @State private var name: String
  @State private var description: String
  @State private var commandRows: [CommandRow]
  @State private var saving = false
  @State private var confirmDelete = false
  @State private var errorMessage: String?

  init(
    draft: SettingsLanesPage.LaneTemplateDraft,
    canDelete: Bool,
    onSave: @escaping (SettingsLanesPage.LaneTemplateDraft) async -> String?,
    onDelete: @escaping (String) async -> String?
  ) {
    self.initial = draft
    self.canDelete = canDelete
    self.onSave = onSave
    self.onDelete = onDelete
    _name = State(initialValue: draft.name)
    _description = State(initialValue: draft.description)
    let initialCommands = draft.setupCommands.isEmpty ? [""] : draft.setupCommands
    _commandRows = State(initialValue: initialCommands.map { CommandRow(text: $0) })
  }

  private var canSubmit: Bool {
    !saving && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    NavigationStack {
      Form {
        if let errorMessage {
          Section {
            Text(errorMessage)
              .font(.system(size: 13))
              .foregroundStyle(ADEColor.danger)
          }
        }
        Section("Template") {
          TextField("Name (e.g. Web + DB)", text: $name)
          TextField("Description (optional)", text: $description)
        }
        Section {
          ForEach($commandRows) { $row in
            HStack(alignment: .top, spacing: 8) {
              TextField("Shell command (e.g. npm ci)", text: $row.text, axis: .vertical)
                .font(.adeMono(13))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .lineLimit(1...5)
              if commandRows.count > 1 {
                Button {
                  commandRows.removeAll { $0.id == row.id }
                } label: {
                  Image(systemName: "minus.circle.fill")
                    .foregroundStyle(ADEColor.textMuted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove command")
              }
            }
          }
          Button {
            commandRows.append(CommandRow(text: ""))
          } label: {
            Label("Add command", systemImage: "plus")
          }
        } header: {
          Text("Setup commands")
        } footer: {
          Text("Each command runs in order and stops setup if it fails.")
        }
        if canDelete {
          Section {
            Button("Delete template", role: .destructive) {
              confirmDelete = true
            }
            .disabled(saving)
          }
        }
      }
      .navigationTitle(initial.isNew ? "New template" : "Edit template")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
            .disabled(saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(saving ? "Saving…" : "Save") {
            saving = true
            errorMessage = nil
            let updated = SettingsLanesPage.LaneTemplateDraft(
              id: initial.id,
              name: name.trimmingCharacters(in: .whitespacesAndNewlines),
              description: description,
              setupCommands: commandRows.map(\.text),
              existing: initial.existing
            )
            Task {
              defer { saving = false }
              if let err = await onSave(updated) {
                errorMessage = err
              } else {
                dismiss()
              }
            }
          }
          .disabled(!canSubmit)
        }
      }
      .alert("Delete “\(initial.name)”?", isPresented: $confirmDelete) {
        Button("Delete", role: .destructive) {
          saving = true
          Task {
            defer { saving = false }
            if let err = await onDelete(initial.id) {
              errorMessage = err
            } else {
              dismiss()
            }
          }
        }
        Button("Cancel", role: .cancel) {}
      }
    }
  }
}
