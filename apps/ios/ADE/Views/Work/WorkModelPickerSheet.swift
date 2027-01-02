import SwiftUI

enum WorkModelPickerScope: Equatable {
  case project
  case personal
}

/// Whether tapping a model in `WorkModelPickerSheet` switches the active chat's
/// model (`use`) or inserts a `@model:` mention chip into the prompt (`tag`).
enum WorkModelPickerMode: String, CaseIterable, Equatable {
  case use
  case tag
}

/// Returns the active model's row under `option` when selecting `option` in
/// `WorkPayerBar` should commit immediately (without dismissing the sheet).
/// Returns nil in `Tag @` mode, while busy, when `option` is blocked, or when
/// the currently selected model is not available under `option`.
func workModelPickerRowToCommitOnPayerChange(
  option: WorkPayerOption,
  rowsForOption: [WorkModelOption],
  selectedModelId: String,
  selectedRuntimeProvider: String,
  isDirectActive: Bool = false,
  pickerMode: WorkModelPickerMode,
  isBusy: Bool
) -> WorkModelOption? {
  guard pickerMode != .tag, !isBusy, option.stop == nil else { return nil }
  guard selectedRuntimeProvider == option.harness.rawValue else { return nil }
  if option.kind != .api, isDirectActive { return nil }
  guard let match = rowsForOption.first(where: { row in
    if option.kind == .api { return row.id == selectedModelId }
    return workModelIdsEquivalent(row.id, selectedModelId)
  }) else { return nil }
  guard match.isAvailable else { return nil }
  return match
}

/// Which machine the Free page asks about free models and downloads OpenCode
/// on: the chat's own machine, never a default one.
enum WorkFreeModelsMachine {
  /// The machine the picker's catalog comes from: the project connection, or
  /// the personal chat's machine.
  case automatic
  case host(ProviderAccountsHost)
  /// No connection to the chat's machine: the Free page lists what the catalog
  /// has and offers no download.
  case unreachable
}

/// Resolves the explicit `SyncCatalogProject` for `chat.modelCatalog` when an
/// in-chat model picker queries the workspace owner (`ADE-IOS-45`). Returns
/// nil for personal chats, remote-machine chats (which query their own host via
/// `catalogMachine`), and chats belonging to the workspace owner's active open
/// project. Returns the chat's own project when an account project is focused
/// or the chat belongs to another project/checkout on the workspace owner.
func workModelPickerCatalogProject(
  isPersonalChat: Bool,
  isWorkspaceOwner: Bool,
  workspaceMachineKey: String?,
  chatContext: WorkChatCrossProjectContext?,
  commandScope: (projectId: String?, rootPath: String?),
  isAccountProjectScope: Bool,
  isActiveProject: (String, String?) -> Bool
) -> SyncCatalogProject? {
  guard !isPersonalChat, isWorkspaceOwner else { return nil }
  func workspaceProject(_ rawId: String, rootPath: String?) -> (projectId: String, rootPath: String?)? {
    let parsed = syncFleetParseMarkedProjectId(rawId)
    if let parsed, parsed.machineKey != workspaceMachineKey { return nil }
    let plainId = (parsed?.projectId ?? rawId).trimmingCharacters(in: .whitespacesAndNewlines)
    return plainId.isEmpty ? nil : (plainId, rootPath)
  }
  let candidate: (projectId: String, rootPath: String?)? = {
    if let context = chatContext,
       context.machineKey == nil || context.machineKey == workspaceMachineKey,
       let resolved = workspaceProject(context.projectId, rootPath: context.projectRootPath) {
      return resolved
    }
    if let rawId = commandScope.projectId,
       let resolved = workspaceProject(rawId, rootPath: commandScope.rootPath) {
      return resolved
    }
    return nil
  }()
  guard let candidate else { return nil }
  if !isAccountProjectScope, isActiveProject(candidate.projectId, candidate.rootPath) {
    return nil
  }
  return SyncCatalogProject(id: candidate.projectId, rootPath: candidate.rootPath)
}

/// Resolves the model picker's target machine and workspace project for
/// a chat session opened from a sheet outside `WorkChatSessionView` (handoff
/// sheets).
@MainActor
func workChatModelPickerTarget(
  syncService: SyncService,
  sessionId: String
) -> (machine: WorkFreeModelsMachine, project: SyncCatalogProject?) {
  if let remote = syncService.remoteChatConnection(for: sessionId) {
    return (.host(remote), nil)
  }
  if syncService.isRemoteMachineChat(sessionId: sessionId) {
    return (.unreachable, nil)
  }
  let project = workModelPickerCatalogProject(
    isPersonalChat: false,
    isWorkspaceOwner: true,
    workspaceMachineKey: syncService.workspaceMachineKey,
    chatContext: nil,
    commandScope: syncService.chatCommandScope(for: sessionId),
    isAccountProjectScope: syncService.isAccountProjectScope,
    isActiveProject: { syncService.isActiveProject(id: $0, rootPath: $1) }
  )
  return (.host(syncService), project)
}

/// True when a catalog read ended due to cancellation or an expected scoping /
/// link condition (`ADE` error codes `14` not connected / unsupported, `15`
/// offline / action unavailable on this machine, `24` socket-close / transport
/// abort, `26` account-project scope refusal / switching project / connection
/// closed). Stops per-provider refresh loops without capturing Sentry noise
/// (`ADE-IOS-45`).
func workModelPickerShouldStopRefresh(_ error: Error, taskCancelled: Bool = false) -> Bool {
  if taskCancelled || error is CancellationError { return true }
  let nsError = error as NSError
  return nsError.domain == "ADE" && (nsError.code == 14 || nsError.code == 15 || nsError.code == 24 || nsError.code == 26)
}

/// Whether the host serving `WorkModelPickerSheet`'s main catalog currently has
/// a live link, checking remote `.personal` chats against their own machine's
/// fleet connection instead of the workspace owner.
@MainActor
func workModelPickerCatalogHostConnected(
  commandScope: WorkModelPickerScope,
  catalogFromOtherLink: Bool,
  catalogMachine: WorkFreeModelsMachine,
  personalMachineKey: String?,
  workspaceMachineKey: String?,
  workspaceConnected: Bool,
  fleetConnectionConnected: (String) -> Bool
) -> Bool {
  if commandScope == .personal {
    let key = personalMachineKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !key.isEmpty && key != workspaceMachineKey {
      return fleetConnectionConnected(key)
    }
    return workspaceConnected
  }
  if catalogFromOtherLink {
    if case .host(let host) = catalogMachine {
      return host.providerAccountsConnected
    }
    return false
  }
  return workspaceConnected
}

/// The account's live OpenCode registry lists models. Access still depends on the key.
/// A Console key names the exact subset the person chose on each plan.
/// Neither the machine's ambient models nor a sleeping chat's saved copy
/// can fill holes in this list.
struct WorkConsoleInventory {
  private let listed: [String: CloudCatalogModel]
  let hasListing: Bool

  init(_ catalog: CloudModelCatalog?) {
    let provider = catalog?.providers.first { $0.provider == "opencode" }
    hasListing = provider != nil
    var models: [String: CloudCatalogModel] = [:]
    for model in provider?.models ?? [] {
      guard model.free == nil, model.credentialId == nil, model.apiConnectionName == nil,
            model.id.hasPrefix("opencode/opencode/") || model.id.hasPrefix("opencode/opencode-go/") else { continue }
      models[model.id] = model
    }
    listed = models
  }

  /// Only Zen has a free tier. A Go model can also end in "-free".
  static func requiresPayer(_ id: String) -> Bool {
    id.hasPrefix("opencode/opencode-go/") || (id.hasPrefix("opencode/opencode/") && !workIsFreeModel(id))
  }

  /// WorkPayerModel observes this store for both local and Cloud destinations.
  /// A failed refresh leaves the store's previous catalog on screen elsewhere.
  @MainActor static var current: Self {
    let store = AccountCloudLaunchStore.shared
    return Self(store.catalogError == nil ? store.catalog : nil)
  }

  @MainActor static func needed(by payers: WorkPayerModel) -> Bool {
    payers.listsPayers && ApiConnectionsStore.shared.loaded && ApiConnectionsStore.shared.connections.contains {
      $0.openCodeConsole == true && $0.effectiveHarnesses.contains(.opencode)
    }
  }

  private func consoleKey(_ payer: WorkPayerOption) -> ApiConnectionItem? {
    guard payer.harness == .opencode, payer.kind == .api,
          let item = payer.api, item.openCodeConsole == true, item.effectiveHarnesses.contains(.opencode),
          payer.selection.matches(ConnectionSelection(
            source: payer.selection.source, id: item.connectionId, keyVersion: item.revision
          )) else { return nil }
    return item
  }

  /// Checking a saved choice or a tap must recheck the exact key and model.
  func row(_ id: String, for payer: WorkPayerOption) -> WorkModelOption? {
    guard let key = consoleKey(payer), key.models.contains(id) else { return nil }
    return listedRow(id, for: payer)
  }

  /// Iterate the key once. The same model on two keys means two distinct rows.
  func rows(of payer: WorkPayerOption, cli: Bool) -> [WorkModelOption] {
    guard payer.api?.openCodeConsole == true else { return WorkModelOption.rows(of: payer, cli: cli) }
    guard !listed.isEmpty, let key = consoleKey(payer) else { return [] }
    var seen = Set<String>()
    return key.models.compactMap { id in
      seen.insert(id).inserted ? listedRow(id, for: payer) : nil
    }
  }

  private func listedRow(_ id: String, for payer: WorkPayerOption) -> WorkModelOption? {
    guard let entry = listed[id], ApiConnectionValidation.openCodeConsoleModelSource(id) == payer.selection.source,
          let parts = openCodeRegistryParts(id) else { return nil }
    let title = nonEmptyTrimmed(entry.displayName).flatMap {
      $0 == id || $0 == "\(parts.source)/\(parts.modelId)" ? nil : $0
    }
    var row = WorkModelOption(
      id: id, displayName: title ?? parts.modelId, tier: .balanced, tagline: "", provider: "opencode",
      reasoningEfforts: entry.reasoningTiers.map { AgentChatModelReasoningEffort(effort: $0, description: "") },
      defaultReasoningEffort: entry.defaultReasoningEffort
    )
    row.payer = payer
    return row
  }

  /// A paid registry row is never a bare, selectable model. Keep the current
  /// chat readable even if its original key or model is no longer listed.
  static func ambient(_ groups: [WorkModelCatalogGroup], current: String?) -> [WorkModelCatalogGroup] {
    var result = groups.compactMap { group -> WorkModelCatalogGroup? in
      guard group.key == "opencode" else { return group }
      let providers = group.providers.compactMap { provider -> WorkModelProvider? in
        let models = provider.models.filter { !requiresPayer($0.id) }
        guard !models.isEmpty else { return nil }
        return WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
      }
      guard !providers.isEmpty else { return nil }
      return WorkModelCatalogGroup(key: group.key, displayName: group.displayName, providers: providers)
    }
    if let current, requiresPayer(current), let parts = openCodeRegistryParts(current) {
      let model = WorkModelOption(
        id: current, displayName: parts.modelId, tier: .balanced, tagline: "", provider: "opencode", isAvailable: false
      )
      let tab = WorkModelProvider(key: "current:opencode", displayName: "Current", models: [model])
      if let index = result.firstIndex(where: { $0.key == "opencode" }) {
        let group = result[index]
        result[index] = WorkModelCatalogGroup(key: group.key, displayName: group.displayName, providers: [tab] + group.providers)
      } else {
        result.append(WorkModelCatalogGroup(key: "opencode", displayName: "OpenCode", providers: [tab]))
      }
    }
    return result
  }
}

/// Mobile model picker — desktop-shaped Favorites / Recents / Providers layout.
/// Mirrors `apps/desktop/src/renderer/components/shared/ModelPicker/`: a
/// vertical rail on the leading edge picks the section (Favorites, Recents,
/// or a provider family), and the trailing pane shows the matching model
/// rows with a search field on top.
///
/// Favorites live on the ADE account (`/account/model-favorites`), so the same
/// starred models follow the user across the desktop, the web and this app.
/// Recents come from the connected machine (`modelPicker.getRecents` /
/// `pushRecent`).
struct WorkModelPickerSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let currentModelId: String
  let currentProvider: String
  private let initialProvider: String?
  private let preferNonFreeDefault: Bool
  let currentReasoningEffort: String
  let currentCodexFastMode: Bool
  /// False when the account forbids Fast. Rows then draw the bolt toggle
  /// disabled; the composer's bolt already shows the locked glyph.
  let fastModeAllowed: Bool
  let availableModelIds: [String]?
  let launchAvailabilityMode: WorkLaunchAvailabilityMode
  let onSwitchToChat: (() -> Void)?
  let lanes: [LaneSummary]
  let isBusy: Bool
  let commandScope: WorkModelPickerScope
  let personalMachineKey: String?
  /// Extra per-model gate applied on top of availability scoping. Surfaces with
  /// a narrower contract than "every configured model" pass one — the CTO only
  /// accepts providers that can redirect a live turn.
  let modelFilter: ((WorkModelOption) -> Bool)?
  /// Offer only this runtime provider's catalog group (a side chat stays on
  /// its main chat's provider). The group, not a model's brand, is what the
  /// host checks.
  let runtimeProviderLock: String?
  /// The connected machine's saved Custom harnesses, from
  /// `account.getMachineInventory`. Empty against a host that does not
  /// advertise the action, which also hides the Custom rail entry.
  let harnessPresets: [SyncMachineInventoryPreset]
  /// Launching with a preset is only meaningful where the caller can carry the
  /// id through its create/launch call. Surfaces that cannot pass one leave
  /// this nil and never see the Custom section.
  let onSelectPreset: ((SyncMachineInventoryPreset) -> Void)?
  /// The preset the surface currently runs on, so the Custom list marks the
  /// chosen setup by its id rather than by "some row shares its model".
  let selectedPresetId: String?
  /// Copilot's context tier and Auto profile the chat runs on. Empty for
  /// every other provider. `copilotAutoTierPending` is true while the runtime
  /// holds a profile change until the next message.
  let currentCopilotContextTier: String
  let currentCopilotAutoTier: String?
  let copilotAutoTierPending: Bool
  /// Reports the Copilot tiers with each selection, before `onSelect` fires.
  let onSelectCopilotTiers: ((String, String?) -> Void)?
  let onSelect: (WorkModelOption, String?, String, Bool) -> Void
  /// When provided by a composer, enables tagging models into the prompt (either
  /// directly when opened via `"Browse models…"` with `initialMode: .tag`, or
  /// via long-press `"Tag in prompt"` in normal picker mode) without switching
  /// the chat's active model.
  let onTagModel: ((WorkModelOption, String?, String) -> Void)?
  let pickerMode: WorkModelPickerMode
  /// ADE Cloud's models, when the chat starts on ADE Cloud: the picker lists
  /// these instead of asking the connected machine, which may not exist.
  let cloudCatalog: CloudModelCatalog?
  /// The chat whose DAEX Cloud computer is not awake (with `cloudCatalog`):
  /// the picker prefers the models that computer saved before it rested
  /// (`workRestingCloudCatalog`). Reading them never wakes it.
  let restingCloudChatId: String?
  let onWakeForPayerChange: (() -> Void)?
  let existingCloudChat: Bool
  let selectionFailure: String?
  let retryLabel: String?
  let retrySelection: (() -> Void)?
  /// Explicit Grok Build billing switch (`account:grok` or `key:xai:default` +
  /// pinned `keyVersion`) with optional selected reasoning effort for an
  /// existing chat on its own live computer.
  let onSelectGrokBilling: ((ChatSessionConnection, String, String?) -> Void)?
  @State private var needsLivePayer = false
  @State private var stagedGrokBilling: ChatSessionConnection? = nil
  let freeModelsMachine: WorkFreeModelsMachine
  /// Where a `.project` catalog is read: `.automatic` is the workspace owner
  /// connection; another machine's host reads that machine's models (the
  /// CTO's home); `.unreachable` lists none rather than the workspace owner's.
  let catalogMachine: WorkFreeModelsMachine
  /// the workspace owner's project the models are read in; nil = the open project.
  let catalogProject: SyncCatalogProject?
  /// The chat reports to its parent (`workChatReportsToParent`), so it never
  /// runs an ADE Free Model: their rows stay listed, greyed with the lock and
  /// the reason, and a tap only says why.
  let adeFreeModelsBlockedInChat: Bool
  /// The footer's per-message actions (`WorkMessageActionsMenuButton`), built
  /// by the caller for its chat's agent, effort and draft. Nil where there is
  /// no message to change (a handoff).
  let messageActions: AnyView?
  /// The accounts and keys a new chat can start on, as tabs of each agent.
  /// A tab only changes the list; a press on a model names the payer.
  @ObservedObject private var payers: WorkPayerModel

  init(
    currentModelId: String,
    currentProvider: String,
    initialProvider: String? = nil,
    preferNonFreeDefault: Bool = false,
    messageActions: AnyView? = nil,
    currentReasoningEffort: String = "",
    currentCodexFastMode: Bool = false,
    fastModeAllowed: Bool = true,
    availableModelIds: [String]? = nil,
    launchAvailabilityMode: WorkLaunchAvailabilityMode = .chat,
    onSwitchToChat: (() -> Void)? = nil,
    lanes: [LaneSummary] = [],
    commandScope: WorkModelPickerScope = .project,
    personalMachineKey: String? = nil,
    harnessPresets: [SyncMachineInventoryPreset] = [],
    catalogProject: SyncCatalogProject? = nil,
    isBusy: Bool,
    modelFilter: ((WorkModelOption) -> Bool)? = nil,
    runtimeProviderLock: String? = nil,
    onSelectPreset: ((SyncMachineInventoryPreset) -> Void)? = nil,
    selectedPresetId: String? = nil,
    currentCopilotContextTier: String = "default",
    currentCopilotAutoTier: String? = nil,
    copilotAutoTierPending: Bool = false,
    onSelectCopilotTiers: ((String, String?) -> Void)? = nil,
    cloudCatalog: CloudModelCatalog? = nil,
    restingCloudChatId: String? = nil,
    onWakeForPayerChange: (() -> Void)? = nil,
    freeModelsMachine: WorkFreeModelsMachine = .automatic,
    catalogMachine: WorkFreeModelsMachine = .automatic,
    adeFreeModelsBlockedInChat: Bool = false,
    payers: WorkPayerModel? = nil,
    existingCloudChat: Bool = false,
    selectionFailure: String? = nil,
    retryLabel: String? = nil,
    retrySelection: (() -> Void)? = nil,
    initialMode: WorkModelPickerMode = .use,
    onTagModel: ((WorkModelOption, String?, String) -> Void)? = nil,
    onSelectGrokBilling: ((ChatSessionConnection, String, String?) -> Void)? = nil,
    onSelect: @escaping (WorkModelOption, String?, String, Bool) -> Void
  ) {
    self.messageActions = messageActions
    _payers = ObservedObject(wrappedValue: payers ?? .inactive)
    self.cloudCatalog = cloudCatalog
    self.restingCloudChatId = restingCloudChatId
    self.onWakeForPayerChange = onWakeForPayerChange
    self.existingCloudChat = existingCloudChat
    self.selectionFailure = selectionFailure
    self.retryLabel = retryLabel
    self.retrySelection = retrySelection
    self.onSelectGrokBilling = onSelectGrokBilling
    self.freeModelsMachine = freeModelsMachine
    self.catalogMachine = catalogMachine
    self.catalogProject = catalogProject
    self.adeFreeModelsBlockedInChat = adeFreeModelsBlockedInChat
    self.currentModelId = currentModelId
    self.currentProvider = currentProvider
    self.initialProvider = initialProvider
    self.preferNonFreeDefault = preferNonFreeDefault
    self.currentReasoningEffort = currentReasoningEffort
    self.currentCodexFastMode = currentCodexFastMode
    self.fastModeAllowed = fastModeAllowed
    self.availableModelIds = availableModelIds
    self.launchAvailabilityMode = launchAvailabilityMode
    self.onSwitchToChat = onSwitchToChat
    self.lanes = lanes
    self.commandScope = commandScope
    self.personalMachineKey = personalMachineKey
    self.isBusy = isBusy
    self.modelFilter = modelFilter
    self.runtimeProviderLock = runtimeProviderLock
    self.harnessPresets = harnessPresets
    self.onSelectPreset = onSelectPreset
    self.selectedPresetId = selectedPresetId
    self.currentCopilotContextTier = workCopilotContextTier(currentCopilotContextTier)
    self.currentCopilotAutoTier = currentCopilotAutoTier
    self.copilotAutoTierPending = copilotAutoTierPending
    self.onSelectCopilotTiers = onSelectCopilotTiers
    self.onSelect = onSelect
    self.onTagModel = onTagModel
    self.pickerMode = onTagModel != nil ? initialMode : .use
    // A recovery shortcut is an explicit selection, even while the catalog is loading.
    if let initialProvider {
      _selection = State(initialValue: .providerGroup(key: initialProvider, label: workProviderSignInLabel(initialProvider)))
      _userPickedRail = State(initialValue: true)
    }
    _selectedModelId = State(initialValue: currentModelId)
    _selectedRuntimeProvider = State(initialValue: currentProvider)
    _selectedReasoningEffort = State(initialValue: currentReasoningEffort)
    _selectedCodexFastMode = State(initialValue: currentCodexFastMode)
    _selectedCopilotContextTier = State(initialValue: workCopilotContextTier(currentCopilotContextTier))
    _selectedCopilotAutoTier = State(initialValue: currentCopilotAutoTier)
  }

  @StateObject private var picker = ModelPickerStore()
  /// The account's ADE Free Models answer (`CloudPhoneAccount.freeModels`):
  /// their rows show on any machine, only while it lists them.
  @ObservedObject private var accountStore = AccountCloudStore.shared
  /// ADE Cloud's own free marking of its models, by id.
  @State private var cloudFreeEntries: [String: WorkFreeModelEntry] = [:]
  /// The ADE Free Model the person picked while it is locked or before
  /// agreeing to the sheet: the one sheet shows the lock, then the consent.
  @State private var consentModel: WorkModelOption?
  @State private var pendingCloudKey: WorkModelOption?
  /// A tap on an ADE Free Model in a chat that reports to its parent: the reason, nothing picked.
  @State private var blockedFreeModelNotice = false
  @State private var showsCloudPlans = false
  /// The API keys page, opened from a picker banner with the matching sheet.
  @State private var apiKeysRequest: WorkApiKeysRequest?
  /// Incremented by the fleet observer only when the target remote host's
  /// connected boolean actually flips, so reconnect retries fire without
  /// re-rendering on unrelated fleet updates.
  @State private var fleetHostLinkTick = 0
  @State private var selection: ModelPickerRailSelection = .favorites
  @State private var searchText: String = ""
  /// `scopedCatalog` is O(models) and `catalog` is read ~10x per body pass, which
  /// SwiftUI re-runs on every search keystroke, so scope once and read the result.
  ///
  /// The raw groups are retained because scoping also depends on `availableModelIds`
  /// and `launchAvailabilityMode`. Those are `let`s, but a `let` on a View struct is
  /// not a constant input: the parent replaces the whole struct while `@State`
  /// persists, so both can change under a live cache. `.onChange` below re-scopes
  /// from the raw copy. Write both only through `setHostGroups` so they cannot drift.
  @State private var rawCatalogGroups: [WorkModelCatalogGroup]?
  @State private var scoped = PickerCatalog(groups: [], freeGroups: [])
  @State private var isLoadingCatalog = false
  @State private var catalogRetryNonce = 0
  @State private var loadedConsoleScope: [String]?
  @State private var consoleRetryNonce = 0
  /// Why ADE Cloud's model list didn't load (the account server failed).
  @State private var cloudCatalogError: String?
  /// When a resting chat's picker stops waiting for the models its computer saved (`loadCloudCatalog`).
  @State private var savedModelsWaitEnds: ContinuousClock.Instant?
  /// Why the computer's model list didn't load: shown with a retry instead
  /// of an empty page that reads as "no favorites" or "connect a provider".
  @State private var machineCatalogError: String?
  /// The `catalogMachineKey` whose models the page lists.
  @State private var loadedCatalogMachineKey: String?
  @State private var didPickInitialSelection = false
  @State private var selectedProviderTabKey: String?
  /// The account or key looked at in each source tab, by "agent|source".
  /// Looking never bills: another computer or model list starts over.
  @State private var shownPayers: [String: ConnectionSelection] = [:]
  @State private var selectedModelId: String
  @State private var selectedRuntimeProvider: String
  @State private var selectedReasoningEffort: String
  @State private var selectedCodexFastMode: Bool
  @State private var selectedCopilotContextTier: String
  @State private var selectedCopilotAutoTier: String?
  @State private var fallbackLoginLanes: [LaneSummary] = []
  @State private var terminalLoginProvider: String? = nil
  @State private var piLoginBusy = false
  @State private var piLoginError: String?
  /// The chat machine's free-models answer; nil = someone is signed in there.
  @State private var freeStatus: WorkFreeModelsStatus?
  /// The person tapped a rail entry, so a late status never moves them.
  @State private var userPickedRail = false
  @State private var freeCatalogRefreshing = false
  @StateObject private var freeSetup = WorkFreeModelsSetup()
  /// The free machine's own catalog, when it is not the machine the main
  /// catalog comes from (see `separateFreeModelsHost`).
  @State private var freeHostCatalogGroups: [WorkModelCatalogGroup]?
  /// The free machine the page shows now. A late read for another machine
  /// is dropped.
  @State private var freeModelsHostKey: String?

  /// Rebuild the search order and ID lookup only when the scoped catalogs change.
  /// The main machine wins exact-ID duplicates from a separate Free machine.
  private struct PickerCatalog {
    let groups: [WorkModelCatalogGroup]
    /// `groups` as the rail and its provider pages show them (`withoutAdeFreeModels`),
    /// with the "API keys" page.
    let railGroups: [WorkModelCatalogGroup]
    /// The same without that page, for a picker that lists each saved
    /// connection under its agents.
    let ownGroups: [WorkModelCatalogGroup]
    let freeGroups: [WorkFreeModelGroup]
    private(set) var models: [WorkModelOption] = []
    private var indices: [String: Int] = [:]

    init(groups: [WorkModelCatalogGroup], freeGroups: [WorkFreeModelGroup]) {
      self.groups = groups
      ownGroups = groups.compactMap(\.withoutAdeFreeModels)
      railGroups = workModelCatalogGroupsWithApiKeys(ownGroups)
      self.freeGroups = freeGroups
      for group in groups {
        for provider in group.providers { append(provider.models) }
      }
      for group in freeGroups { append(group.models) }
    }

    private mutating func append(_ options: [WorkModelOption]) {
      for model in options where indices[model.id] == nil {
        indices[model.id] = models.count
        models.append(model)
      }
    }

    subscript(id: String) -> WorkModelOption? {
      indices[id].map { models[$0] }
    }
  }

  private var catalog: [WorkModelCatalogGroup] { scoped.groups }
  private var railGroups: [WorkModelCatalogGroup] {
    guard payers.listsPayers else { return scoped.railGroups }
    // An agent with no models of its own here still opens for a saved connection.
    let known = Set(scoped.ownGroups.map(\.key))
    let added = ConnectionHarness.allCases.filter { harness in
      !known.contains(harness.rawValue) && (runtimeProviderLock == nil || runtimeProviderLock == harness.rawValue)
        && payerView(harness)?.sources.contains { $0.options.contains { $0.kind == .api } } == true
    }
    return scoped.ownGroups + added.map { WorkModelCatalogGroup(key: $0.rawValue, displayName: $0.label, providers: []) }
  }
  private var scopedFreeGroups: [WorkFreeModelGroup] { scoped.freeGroups }

  /// The only writer of the catalog pair.
  @MainActor
  private func setHostGroups(_ groups: [WorkModelCatalogGroup]) {
    rawCatalogGroups = groups
    machineCatalogError = nil
    rescopeCatalog()
  }

  /// Another machine's list: back to unloaded, so the new machine's loader
  /// (the workspace owner's cache too) starts from nothing, and none of the
  /// old machine's rows or sub-provider tab stays on screen meanwhile.
  @MainActor
  private func resetHostGroupsForNewMachine() {
    rawCatalogGroups = nil
    rescopeCatalog()
    selectedProviderTabKey = nil
    stagedGrokBilling = nil
    machineCatalogError = nil
    // The old list's read no longer ends this.
    isLoadingCatalog = false
    savedModelsWaitEnds = nil
  }

  /// Re-scope in place when a scoping input changes without the host catalog changing.
  @MainActor
  private func rescopeCatalog() {
    let groups = scopedCatalog(WorkConsoleInventory.ambient(
      rawCatalogGroups ?? [], current: currentProvider == "opencode" ? currentModelId : nil
    ))
    scoped = PickerCatalog(groups: groups, freeGroups: freeGroups(scopedMain: groups))
  }

  /// The DAEX version of the computer the chat's free model runs on. Nil when not known.
  private var freeModelsHostVersion: String? {
    if let connection = freeModelsHost as? MachineConnection { return connection.hostAppVersion }
    guard freeModelsHost === syncService else { return nil }
    return syncService.workspaceMachineKey.flatMap { syncService.hostAppVersionByMachineKey[$0] }
  }

  /// The account's DAEX Free Models, without one the chat's computer is too old
  /// to run or one a newer model replaced.
  private var offeredAdeFree: CloudFreeModelsState? {
    accountStore.account?.freeModels?.listed(onVersion: freeModelsHostVersion, current: currentModelId)
  }

  /// The Free page's DAEX tab is on screen: the day's bar, and rows cheapest first.
  private var showsAdeFreeTab: Bool {
    !isSearching && effectiveSelection == .free && activeFreeSource == workAdeFreeModelsSource
  }

  /// Upgrade rows are informational. They never enter the selectable catalog or favorites.
  private var plusModels: [WorkAdeFreeModel] {
    guard showsAdeFreeTab, !adeFreeModelsBlockedInChat, modelFilter == nil, runtimeProviderLock == nil,
          availableModelIds == nil, let free = offeredAdeFree, let upgrades = free.upgradeModelIds else { return [] }
    return workAdeFreeModels.filter { $0.paidOnly && upgrades.contains($0.id) && !free.lists($0.id) }
  }

  /// The Free page lists the free machine's models only. Until that machine
  /// answers, it lists none, never the main catalog's machine's.
  private func freeGroups(scopedMain: [WorkModelCatalogGroup]) -> [WorkFreeModelGroup] {
    // The ADE Free Models come from the account: any machine, never a CLI launch.
    let adeFree = offeredAdeFree
    let include = launchAvailabilityMode != .cli
    let fill = modelFilter == nil && runtimeProviderLock == nil && availableModelIds == nil
    guard separateFreeModelsHost != nil else {
      return workFreeModelGroups(scopedMain, adeFree: adeFree, cloudFree: cloudFreeEntries, includeAdeFree: include, fillFromAccount: fill)
    }
    return workFreeModelGroups(scopedCatalog(WorkConsoleInventory.ambient(freeHostCatalogGroups ?? [], current: nil)), adeFree: adeFree, includeAdeFree: include, fillFromAccount: fill)
  }

  /// Drops the ADE Free Models the account doesn't list (or that can't run in
  /// a CLI launch) from every page, so none is picked around the account's answer.
  private func gatingAdeFreeModels(_ groups: [WorkModelCatalogGroup]) -> [WorkModelCatalogGroup] {
    let adeFree = offeredAdeFree
    let allowed = launchAvailabilityMode != .cli
    return groups.compactMap { group -> WorkModelCatalogGroup? in
      let providers = group.providers.compactMap { provider -> WorkModelProvider? in
        let models = provider.models.filter { !workIsAdeFreeModel($0.id) || (allowed && adeFree?.offers($0.id) == true) }
        guard !models.isEmpty else { return nil }
        guard models.count != provider.models.count else { return provider }
        return WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
      }
      guard !providers.isEmpty else { return nil }
      return WorkModelCatalogGroup(key: group.key, displayName: group.displayName, providers: providers)
    }
  }

  /// The machine the Free page reads and downloads on. ADE Cloud's own models
  /// have none: they list the catalog's free models, and never look for
  /// OpenCode on a machine.
  private var freeModelsHost: ProviderAccountsHost? {
    guard cloudCatalog == nil else { return nil }
    switch freeModelsMachine {
    case .host(let host): return host
    case .unreachable: return nil
    case .automatic:
      if commandScope == .personal, let personalMachineKey, personalMachineKey != syncService.workspaceMachineKey {
        return syncService.machineFleet?.connection(for: personalMachineKey)
      }
      if catalogFromOtherLink {
        if case .host(let host) = catalogMachine { return host }
        return nil
      }
      return syncService
    }
  }

  /// A `.project` catalog read from another machine than the workspace owner
  /// connection, or from none (`catalogMachine`).
  private var catalogFromOtherLink: Bool {
    guard commandScope == .project else { return false }
    switch catalogMachine {
    case .automatic: return false
    case .host(let host): return !(host === syncService)
    case .unreachable: return true
    }
  }

  /// True when the active catalog target reads from a remote `MachineFleet`
  /// connection rather than the project link or a static
  /// saved cloud catalog.
  private var catalogObservesFleet: Bool {
    guard cloudCatalog == nil else { return false }
    if catalogFromOtherLink { return true }
    if commandScope == .personal {
      let key = personalMachineKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return !key.isEmpty && key != syncService.workspaceMachineKey
    }
    return false
  }

  private var catalogFleetWatchKey: String {
    guard catalogObservesFleet else { return "none" }
    let fleetId = syncService.machineFleet.map { String(describing: ObjectIdentifier($0)) } ?? "nil"
    return "\(catalogMachineKey)|\(fleetId)"
  }

  /// Whether the host serving the main catalog currently has a live link.
  private var catalogHostConnected: Bool {
    let _ = fleetHostLinkTick
    return workModelPickerCatalogHostConnected(
      commandScope: commandScope,
      catalogFromOtherLink: catalogFromOtherLink,
      catalogMachine: catalogMachine,
      personalMachineKey: personalMachineKey,
      workspaceMachineKey: syncService.workspaceMachineKey,
      workspaceConnected: syncService.connectionState == .connected,
      fleetConnectionConnected: { key in
        syncService.machineFleet?.connection(for: key)?.providerAccountsConnected == true
      }
    )
  }

  /// Whose models the page lists: the machine, then the project they are read
  /// in. A change of either starts the lists over.
  private var catalogMachineKey: String {
    guard cloudCatalog == nil else { return "cloud" }
    let machine: String
    if commandScope == .personal {
      machine = "personal:\(personalMachineKey ?? syncService.workspaceMachineKey ?? "")"
    } else {
      switch catalogMachine {
      // The project connection can move to another machine under the page.
      case .automatic: machine = "auto:\(syncService.workspaceMachineKey ?? "")"
      case .unreachable: machine = "none"
      case .host(let host): machine = "host:\(WorkFreeModelsStatusStore.key(for: host))"
      }
    }
    guard commandScope == .project, !catalogFromOtherLink else { return machine }
    let project = catalogProject.map { [$0.id, $0.rootPath ?? ""] }
      ?? [syncService.activeProjectId ?? "", syncService.activeProjectRootPath ?? ""]
    return ([machine] + project).joined(separator: "|")
  }

  /// The free machine when the main catalog comes from another machine (New
  /// Chat on a machine that is not the workspace owner, or a chat whose machine
  /// is not the tab's). Its free models are read from it, not from the main
  /// catalog.
  private var separateFreeModelsHost: ProviderAccountsHost? {
    guard cloudCatalog == nil, case .host(let host) = freeModelsMachine else { return nil }
    // The main list comes from another machine: one read serves both when it
    // is the same one.
    if catalogFromOtherLink {
      if case .host(let main) = catalogMachine, main === host { return nil }
      return host
    }
    let catalogMachineKey = commandScope == .personal ? (personalMachineKey ?? syncService.workspaceMachineKey) : nil
    if host === syncService {
      let sameMachine = catalogMachineKey == nil || catalogMachineKey == syncService.workspaceMachineKey
      return sameMachine ? nil : host
    }
    if let connection = host as? MachineConnection, let catalogMachineKey, connection.machineKey == catalogMachineKey {
      return nil
    }
    return host
  }

  /// The Free entry shows wherever free models are listed, or could be after
  /// a download on the chat's machine. A surface that narrows the models
  /// (a fixed list, a provider filter, ADE Cloud) only shows ones it has.
  /// The Free page works with no main catalog: it lists free models, or a
  /// reachable machine can list or set them up.
  private var showsFreeEntry: Bool {
    if !scopedFreeGroups.isEmpty || canSwitchToChat { return true }
    return cloudCatalog == nil && modelFilter == nil && runtimeProviderLock == nil && availableModelIds == nil && freeModelsHost != nil
  }

  private var canSwitchToChat: Bool {
    launchAvailabilityMode == .cli && onSwitchToChat != nil
  }

  private var freeChatAction: (() -> Void)? {
    guard canSwitchToChat, effectiveSelection == .free, !isSearching, let onSwitchToChat else { return nil }
    return {
      // Keep the picker open while the parent's mode change refreshes its catalog.
      userPickedRail = true
      selection = .free
      selectedProviderTabKey = workAdeFreeModelsSource
      onSwitchToChat()
    }
  }

  /// The Free page's source tab: the one picked, else the one holding the
  /// current model, else the first.
  private var activeFreeSource: String? {
    if let selectedProviderTabKey, scopedFreeGroups.contains(where: { $0.source == selectedProviderTabKey }) {
      return selectedProviderTabKey
    }
    return scopedFreeGroups.first(where: { group in group.models.contains { workModelIdsEquivalent($0.id, selectedModelId) } })?.source
      ?? scopedFreeGroups.first?.source
  }

  /// Rail entries, in the desktop rail's order: Free first (so free models are
  /// the first thing a person sees), then Custom, Favorites and Recents, then
  /// one row per provider with models in the active catalog.
  private var railEntries: [ModelPickerRailEntry] {
    var entries: [ModelPickerRailEntry] = []
    if showsFreeEntry {
      entries.append(.free)
    }
    if !harnessPresets.isEmpty, onSelectPreset != nil {
      entries.append(.custom)
    }
    entries.append(contentsOf: [.favorites, .recents])
    for group in railGroups {
      entries.append(.providerGroup(key: group.key, label: groupLabel(group)))
    }
    return entries
  }

  private var customHarnessesAvailable: Bool {
    !harnessPresets.isEmpty && onSelectPreset != nil
  }

  private var visibleHarnessPresets: [SyncMachineInventoryPreset] {
    let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return harnessPresets }
    return harnessPresets.filter { preset in
      preset.name.lowercased().contains(needle)
        || preset.model.lowercased().contains(needle)
        || preset.harness.lowercased().contains(needle)
    }
  }

  private var isSearching: Bool {
    !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var hasConsolePage: Bool {
    (runtimeProviderLock == nil || runtimeProviderLock == "opencode") && WorkConsoleInventory.needed(by: payers)
  }

  // Local and Cloud both use the account registry. A previous destination's
  // read, or a saved catalog from a sleeping machine, cannot unlock a plan.
  private var consoleScope: [String]? {
    guard hasConsolePage, !payers.reading, let user = AccountService.shared.identity?.userId,
          let machine = payers.place?.machineKey else { return nil }
    return [user, machine, payers.place?.fleetKey ?? "", String(consoleRetryNonce)]
  }

  private var consoleInventory: WorkConsoleInventory {
    guard let scope = loadedConsoleScope, scope == consoleScope else { return WorkConsoleInventory(nil) }
    return .current
  }

  private var hasCatalog: Bool {
    !catalog.isEmpty || hasConsolePage
  }


  private var piLoginLane: LaneSummary? {
    let candidateLanes = lanes.isEmpty ? fallbackLoginLanes : lanes
    let activeLanes = candidateLanes.filter { $0.archivedAt == nil }
    return activeLanes.first { $0.laneType == "primary" }
      ?? activeLanes.first
      ?? candidateLanes.first
  }


  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        topControlBar
        selectionStatus
        if let onWakeForPayerChange {
          Button("Wake computer to change account or key") {
            dismiss()
            onWakeForPayerChange()
          }
          .font(.footnote.weight(.semibold))
          .frame(minHeight: 44)
        }
        if isCatalogPending && !worksWithoutCatalog {
          loadingState
        } else if let cloudCatalogError, !hasCatalog {
          cloudCatalogErrorState(cloudCatalogError)
        } else if let machineCatalogError, catalog.isEmpty, !worksWithoutCatalog {
          machineCatalogErrorState(machineCatalogError)
        } else if !hasCatalog && !customHarnessesAvailable && !showsFreeEntry {
          catalogEmptyState
        } else {
          Divider().overlay(ADEKit.rule)
          HStack(spacing: 0) {
            ModelPickerRail(
              entries: railEntries,
              selected: effectiveSelection,
              favoritesCount: picker.favorites.count,
              recentsCount: picker.recents.count,
              onSelect: { next in
                userPickedRail = true
                selection = next
                selectedProviderTabKey = nil
                if case .providerGroup(let key, _) = next {
                  Task { await refreshCatalog(for: key) }
                }
              }
            )
            Divider().overlay(ADEKit.rule)
            if effectiveSelection == .custom {
              customHarnessPane
            } else if isCatalogPending, listsMainCatalog {
              loadingState
            } else if let machineCatalogError, catalog.isEmpty, listsMainCatalog {
              machineCatalogErrorState(machineCatalogError)
            } else {
              ModelPickerContentPane(
                selection: effectiveSelection,
                isSearching: isSearching,
                searchText: searchText,
                models: visibleModels,
                providerTabs: providerTabs,
                selectedProviderTabKey: activePayerTab ?? selectedProviderTabKey,
                selectedModelId: selectedModelId,
                selectedReasoningEffort: selectedReasoningEffort,
                selectedCodexFastMode: selectedCodexFastMode,
                fastModeAllowed: fastModeAllowed,
                favorites: picker.favorites,
                isBusy: isBusy,
                onSelect: { model in select(model: model) },
                onSelectReasoning: { model, effort in select(reasoningEffort: effort, for: model) },
                onToggleFastMode: { model, enabled in select(fastMode: enabled, for: model) },
                selectedCopilotContextTier: selectedCopilotContextTier,
                selectedCopilotAutoTier: selectedCopilotAutoTier,
                copilotAutoTierPending: copilotAutoTierPending,
                onToggleCopilotContext: { model, tier in select(copilotContextTier: tier, for: model) },
                onSelectCopilotAutoTier: { model, tier in select(copilotAutoTier: tier, for: model) },
                onSelectProviderTab: { selectedProviderTabKey = $0 },
                onToggleFavorite: { modelId in
                  guard commandScope == .project else { return }
                  picker.toggleFavorite(modelId, syncService: syncService)
                },
                // Claude and Codex sign in on the catalog host. Pi requires the workspace connection.
                onClaudeLogin: commandScope == .project && claudeLoginHost != nil ? { provider in terminalLoginProvider = provider } : nil,
                isClaudeLoginBusy: terminalLoginProvider != nil,
                claudeLoginError: nil,
                onPiLogin: commandScope == .project && !catalogFromOtherLink ? { Task { await openPiLoginTerminal() } } : nil,
                isPiLoginBusy: piLoginBusy,
                piLoginError: piLoginError,
                onSwitchToChat: freeChatAction,
                freeSetupPhase: freeSetup.phase,
                freeCatalogRefreshing: freeCatalogRefreshing,
                onGetFreeModels: {
                  Task { await freeSetup.start(host: freeModelsHost, onReady: refreshFreeCatalog) }
                },
                onRefreshFreeModels: { Task { await refreshFreeCatalog() } },
                freeModelsLockLine: { model in
                  // The chat's block wins over the account's lock: unlocking would not let this chat run them.
                  if adeFreeModelsBlockedInChat, workIsAdeFreeModel(model.id) { return workAdeFreeModelsReportingRowLine }
                  guard let state = accountStore.account?.freeModels, state.isLocked(model.id) else { return nil }
                  return state.locked?.rowLine
                },
                freeModelsLockDimmed: adeFreeModelsBlockedInChat,
                freeModels: accountStore.account?.freeModels,
                plusModels: plusModels,
                onShowPlans: { showsCloudPlans = true },
                syncService: syncService,
                cheapestFirst: showsAdeFreeTab,
                cloudChat: cloudCatalog != nil && launchAvailabilityMode == .chat,
                runtimeProvider: runtimeProvider(for:),
                dimmedTabs: Set(payerPage?.sources.filter(\.isBlocked).map { Self.payerTab($0.id) } ?? []),
                payerBar: (payerPage != nil || grokBillingState != nil || activePayerTab == "current:opencode") ? AnyView(payerBar) : nil,
                consoleEmpty: consoleEmpty,
                isCurrent: isCurrentRow,
                allowTaggingUnavailable: pickerMode == .tag,
                tagAvailabilityBadge: pickerMode == .tag ? { model in
                  tagRowBadge(for: model)
                } : nil,
                onTagInPrompt: (pickerMode == .use && onTagModel != nil) ? { model in
                  tagInPrompt(model: model)
                } : nil
              )
              .task(id: freeSetupTaskKey) { await checkFreeSetupIfNeeded() }
            }
          }
          .disabled(isBusy)
          Divider().overlay(ADEKit.rule)
          currentModelBar
        }
      }
      .frame(maxWidth: 680)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      .adeAtmosphericBackground(.sheet)
      .toolbar(.hidden, for: .navigationBar)
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .onAppear {
      if commandScope == .project {
        picker.load(syncService: syncService)
      }
    }
    .task {
      await payers.refreshMachineMetadata(using: syncService, force: false)
    }
    .task(id: consoleScope) {
      loadedConsoleScope = nil
      guard let scope = consoleScope else { return }
      await AccountCloudLaunchStore.shared.loadCatalogIfNeeded(using: syncService)
      guard !Task.isCancelled, scope == consoleScope else { return }
      loadedConsoleScope = scope
      pickInitialSelectionIfNeeded()
    }
    .task(id: "\(currentModelId)\u{0}\(currentProvider)\u{0}\(cloudCatalog.map { "\($0.version ?? "")/\($0.providers.count)" } ?? "")\u{0}\(catalogMachineKey)\u{0}\(catalogRetryNonce)") {
      // Another machine now (the CTO's home moved): its list replaces the old one's, never joins it.
      if loadedCatalogMachineKey != catalogMachineKey {
        if loadedCatalogMachineKey != nil { resetHostGroupsForNewMachine() }
        loadedCatalogMachineKey = catalogMachineKey
      }
      rescopeCatalog()
      await loadAndRefreshCatalog()
    }
    // The computer is back: read its models without a tap on Retry.
    .task(id: catalogFleetWatchKey) {
      guard catalogObservesFleet, let fleet = syncService.machineFleet else { return }
      // Catch a link flip that happened between initial render and task start.
      var last = catalogHostConnected
      if last && machineCatalogError != nil && catalog.isEmpty {
        fleetHostLinkTick &+= 1
        retryCatalog()
      }
      for await _ in fleet.$machines.values {
        let now = catalogHostConnected
        if now != last {
          last = now
          fleetHostLinkTick &+= 1
        }
      }
    }
    .onChange(of: catalogHostConnected) { wasConnected, connected in
      guard !wasConnected, connected, machineCatalogError != nil, catalog.isEmpty else { return }
      retryCatalog()
    }
    // The scoped catalog is cached, so a change to either scoping input must
    // re-scope it. Both are `let`s the parent can replace while this `@State`
    // survives, so neither can be assumed constant for the sheet's lifetime.
    .onChange(of: availableModelIds) { _, _ in rescopeCatalog() }
    .onChange(of: launchAvailabilityMode) { _, _ in rescopeCatalog() }
    // The account's ADE Free Models answer (a consent, a country) and the computer's version move their rows.
    .onChange(of: offeredAdeFree) { _, _ in rescopeCatalog() }
    .onChange(of: AccountService.shared.identity?.userId) { _, _ in
      shownPayers = [:]
      needsLivePayer = false
      pendingCloudKey = nil
    }
    .onChange(of: payers.place) { before, after in
      if let before, let after, before.sameDestination(as: after) { return }
      shownPayers = [:]
      needsLivePayer = false
    }
    .onChange(of: selectionFailure) { _, failure in
      if failure != nil { showCurrentSelection() }
    }
    .onChange(of: isBusy) { wasBusy, busy in
      if wasBusy && !busy { showCurrentSelection() }
    }
    .alert("Use this API key?", isPresented: Binding(
      get: { pendingCloudKey != nil },
      set: { if !$0 { pendingCloudKey = nil } }
    ), presenting: pendingCloudKey) { model in
      Button("Use API key") { emitSelection(model, confirmedCloudKey: true) }
      Button("Cancel", role: .cancel) { showCurrentSelection() }
    } message: { model in
      Text("New messages in this chat will be billed to \(model.payer?.label ?? "this key") on \(Brand.cloudName).")
    }
    .alert("This model is not available in this chat", isPresented: $blockedFreeModelNotice) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(workAdeFreeModelsReportingChatMessage)
    }
    .sheet(isPresented: Binding(
      get: { terminalLoginProvider != nil },
      set: { if !$0 { terminalLoginProvider = nil } }
    )) {
      if let loginProvider = terminalLoginProvider, let host = claudeLoginHost {
        ClaudeTerminalSignInSheet(provider: loginProvider, host: host, machineName: (host as? MachineConnection)?.hostName ?? syncService.machineDisplayName) { _ in
          Task { _ = await refreshCatalog(for: loginProvider) }
        }
      }
    }
    .sheet(isPresented: $showsCloudPlans) {
      CloudPaneSheet(syncService: syncService)
    }
    .sheet(item: $apiKeysRequest, onDismiss: {
      guard let place = payers.place else { return }
      Task { await payers.refresh(place, host: payers.keyHost, using: syncService, force: true) }
    }) { request in
      NavigationStack {
        SettingsApiKeysPage(
          syncService: syncService,
          keyHost: apiKeysHost,
          preset: request.console ? .openCodeConsole : nil,
          nativePreset: request.native,
          forCloud: request.forCloud,
          keyPlace: request.sheetPlace
        )
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Done") { apiKeysRequest = nil }
          }
        }
      }
    }
    .sheet(item: $consentModel) { model in
      WorkFreeModelsGateSheet(modelId: model.id, modelName: model.displayName) {
        if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.granted) { return failure }
        consentModel = nil
        select(model: model, consentConfirmed: true)
        return nil
      } onReady: {
        // Unlocked while the sheet was open, and already agreed: picked now.
        // An Agree above already picked it and closed the sheet: nothing twice.
        guard consentModel != nil else { return }
        consentModel = nil
        select(model: model, consentConfirmed: true)
      } onClose: {
        consentModel = nil
      }
    }
    // A machine with nothing signed in opens the picker on the Free page.
    .task(id: freeModelsHost.map { WorkFreeModelsStatusStore.key(for: $0) } ?? "") {
      freeModelsHostKey = freeModelsHost.map { WorkFreeModelsStatusStore.key(for: $0) }
      freeSetup.follow(host: freeModelsHost)
      // Another machine now: drop the last one's free models first.
      if freeHostCatalogGroups != nil {
        freeHostCatalogGroups = nil
        rescopeCatalog()
      }
      await loadFreeStatus()
      await loadSeparateFreeCatalog(mode: "cached")
    }
    .onDisappear { freeSetup.stop() }
  }

  /// Falls back to the first available provider entry only when the user's
  /// last-picked provider group has disappeared from the catalog (e.g. the
  /// host removed it). Favorites/Recents always reflect the user's choice
  /// even when empty — the empty-state hint nudges them to star or pick a
  /// model rather than silently swapping their section.
  private var effectiveSelection: ModelPickerRailSelection {
    if isSearching { return selection }
    switch selection {
    case .favorites, .recents:
      return selection
    case .free:
      return showsFreeEntry ? selection : (firstProviderSelection() ?? .favorites)
    case .custom:
      return customHarnessesAvailable ? selection : (firstProviderSelection() ?? .favorites)
    case .providerGroup(let key, _):
      // Keep a requested provider's sign-in hint visible if it has no models yet.
      if key == initialProvider || railGroups.contains(where: { $0.key == key }) {
        return selection
      }
      return firstProviderSelection() ?? .favorites
    }
  }

  private func firstProviderSelection() -> ModelPickerRailSelection? {
    guard let first = railGroups.first else { return nil }
    return .providerGroup(key: first.key, label: groupLabel(first))
  }

  private func scopedCatalog(_ groups: [WorkModelCatalogGroup]) -> [WorkModelCatalogGroup] {
    gatingAdeFreeModels(scopedCatalogByAvailability(groups))
  }

  private func scopedCatalogByAvailability(_ groups: [WorkModelCatalogGroup]) -> [WorkModelCatalogGroup] {
    let availabilityScoped = applyModelFilter(
      workFilterCatalogForLaunchAvailability(groups, mode: launchAvailabilityMode)
    )
    guard let availableModelIds else { return availabilityScoped }
    let scopedIds = availableModelIds
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    guard !scopedIds.isEmpty else { return [] }
    let matcher = WorkModelIdMatcher(ids: scopedIds)
    return availabilityScoped.compactMap { group -> WorkModelCatalogGroup? in
      let providers = group.providers.compactMap { provider -> WorkModelProvider? in
        let models = provider.models.filter { matcher.matches($0.id) }
        guard !models.isEmpty else { return nil }
        return WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
      }
      guard !providers.isEmpty else { return nil }
      return WorkModelCatalogGroup(key: group.key, displayName: group.displayName, providers: providers)
    }
  }

  /// Drops models the caller's contract excludes, then the providers and groups
  /// that end up empty, so the rail never offers a tab with nothing behind it.
  private func applyModelFilter(_ groups: [WorkModelCatalogGroup]) -> [WorkModelCatalogGroup] {
    guard modelFilter != nil || runtimeProviderLock != nil else { return groups }
    return groups.compactMap { group -> WorkModelCatalogGroup? in
      // LM Studio and Ollama groups run on OpenCode (`runtimeProvider(for:)`).
      let runtimeGroup = group.key == "lmstudio" || group.key == "ollama" ? "opencode" : group.key
      if let runtimeProviderLock, runtimeGroup != runtimeProviderLock { return nil }
      let providers = group.providers.compactMap { provider -> WorkModelProvider? in
        let models = modelFilter.map { provider.models.filter($0) } ?? provider.models
        guard !models.isEmpty else { return nil }
        return WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
      }
      guard !providers.isEmpty else { return nil }
      return WorkModelCatalogGroup(key: group.key, displayName: group.displayName, providers: providers)
    }
  }

  /// No list to show yet, and nothing has said why.
  private var isCatalogPending: Bool {
    catalog.isEmpty && (isLoadingCatalog || (rawCatalogGroups == nil && machineCatalogError == nil && cloudCatalogError == nil))
  }

  /// The rail has a page of its own while the computer's list is missing.
  private var worksWithoutCatalog: Bool {
    hasConsolePage || customHarnessesAvailable || !scopedFreeGroups.isEmpty
  }

  /// The page draws from the computer's list, so it is empty without one.
  private var listsMainCatalog: Bool {
    if hasConsolePage {
      if isSearching || effectiveSelection == .favorites || effectiveSelection == .recents { return false }
      if case .providerGroup("opencode", _) = effectiveSelection { return false }
    }
    if isSearching { return scoped.models.isEmpty }
    // A saved connection lists its own models, with no list from the computer.
    if shownPayer?.kind == .api { return false }
    return effectiveSelection != .free
  }

  private func pickInitialSelectionIfNeeded() {
    guard hasCatalog, !didPickInitialSelection else { return }
    didPickInitialSelection = true
    // A page picked while the list loaded stays.
    guard !userPickedRail else { return }
    // "Change model" from an exhausted Free Model recovery card routes to
    // Favorites -> Recents -> first signed-in provider instead of reopening Free,
    // skipping collections that only contain exhausted Free Models.
    if preferNonFreeDefault {
      let hasUsableNonFree: ([String]) -> Bool = { ids in
        ids.contains { id in
          guard scoped[id] != nil else { return false }
          return !workIsAdeFreeModel(id)
        }
      }
      if hasUsableNonFree(picker.favorites) {
        selection = .favorites
        return
      }
      if hasUsableNonFree(picker.recents) {
        selection = .recents
        return
      }
      if let provider = firstProviderSelection() {
        selection = provider
        return
      }
      if showsFreeEntry {
        selection = .free
        return
      }
      selection = .favorites
      return
    }
    if currentProvider == "opencode", WorkConsoleInventory.requiresPayer(currentModelId) {
      selection = .providerGroup(key: "opencode", label: "OpenCode")
      return
    }
    // Favorites and Recents are empty for a person with nothing signed in.
    if freeStatus?.nothingSignedIn == true, showsFreeEntry {
      selection = .free
      return
    }
    // A chat on a DAEX Free Model opens where its row and the day's bar are.
    if workIsAdeFreeModel(currentModelId), scopedFreeGroups.contains(where: { $0.source == workAdeFreeModelsSource }) {
      selection = .free
      return
    }
    if let activeGroupKey = catalogGroupContaining(modelId: currentModelId) {
      let label = railGroups.first(where: { $0.key == activeGroupKey }).map(groupLabel) ?? activeGroupKey
      selection = .providerGroup(key: activeGroupKey, label: label)
      return
    }
    if !picker.recents.isEmpty {
      selection = .recents
      return
    }
    selection = firstProviderSelection() ?? .favorites
  }

  /// When the user types in the search box every section behaves like a flat
  /// "all models" list; the rail selection becomes informational only.
  private var visibleModels: [WorkModelOption] {
    let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let pool: [WorkModelOption]
    if !needle.isEmpty {
      pool = mixedPayerRows(scoped.models, search: true)
    } else {
      switch effectiveSelection {
      case .favorites:
        pool = savedRows(picker.favorites)
      case .recents:
        pool = savedRows(picker.recents)
      case .providerGroup(let key, _) where payerPage != nil:
        pool = payerPageRows(key)
      case .providerGroup(let key, _):
        let group = railGroups.first(where: { $0.key == key })
        let providers = filteredProviders(for: group)
        pool = providers.flatMap { $0.models }
      case .free:
        let source = activeFreeSource
        pool = scopedFreeGroups.first(where: { $0.source == source })?.models ?? []
      case .custom:
        pool = []
      }
    }

    guard !needle.isEmpty else { return pool }
    return pool.filter { model in
      model.displayName.lowercased().contains(needle) ||
        model.id.lowercased().contains(needle) ||
        model.tagline.lowercased().contains(needle) ||
        (model.apiConnectionCaption ?? "").lowercased().contains(needle) ||
        (model.payerLabel ?? "").lowercased().contains(needle) ||
        workFreeModelMatchesSearch(model.id, needle: needle)
    }
  }

  private var providerTabs: [WorkModelProvider] {
    guard !isSearching else { return [] }
    if effectiveSelection == .free {
      // Sources are the Free page's tabs; one source needs none.
      guard scopedFreeGroups.count > 1 else { return [] }
      return scopedFreeGroups.map { WorkModelProvider(key: $0.source, displayName: $0.label, models: $0.models) }
    }
    guard case .providerGroup(let key, _) = effectiveSelection else { return [] }
    if let page = payerPage {
      return ownProviders(key).filter { _ in page.harness == .opencode }
        + page.sources.map { WorkModelProvider(key: Self.payerTab($0.id), displayName: $0.label, models: []) }
    }
    return railGroups.first(where: { $0.key == key })?.providers.filter { !$0.models.isEmpty } ?? []
  }

  // MARK: Accounts and keys

  private static func payerTab(_ source: String) -> String { "payer:\(source)" }

  private func payerView(_ harness: ConnectionHarness) -> WorkPayerHarness? {
    guard payers.listsPayers else { return nil }
    let cloudCliTag = pickerMode == .tag && payers.place?.isCloud == true && (harness == .claude || harness == .codex)
    return payers.harness(harness, cli: launchAvailabilityMode == .cli || cloudCliTag)
  }

  private func tagRowBadge(for model: WorkModelOption) -> String? {
    let runtime = runtimeProvider(for: model)
    if let payer = model.payer {
      var restingCloudAccountUncarried = false
      if payers.place?.isCloud == true, payers.place?.fleetKey == nil, payer.kind == .account,
         let signIns = AccountCloudLaunchStore.shared.currentAccountSignIns,
         !signIns.unknown, !signIns.carried.isEmpty {
        let carriedEnabled = signIns.carriedOn?.enabled ?? true
        let providerCarried = carriedEnabled
          && ((signIns.carriedOn?.providers[payer.harness.rawValue] ?? signIns.carried[payer.harness.rawValue]) == true)
        restingCloudAccountUncarried = !providerCarried
      }
      if !restingCloudAccountUncarried {
        if payers.place?.isCloud == true, payer.kind == .account,
           (payer.harness == .claude || payer.harness == .codex),
           payer.block == nil || payer.block?.kind == .mode || payer.block?.kind == .cliOnly {
          return nil
        }
        if payer.kind == .key || payer.kind == .api, payer.block == nil {
          return "API"
        }
        if payer.block == nil && model.isAvailable {
          return nil
        }
      }
    } else if model.isAvailable {
      return nil
    }
    if let place = payers.place {
      let snapshot = WorkCrossMachineModelAvailability.Snapshot.current(place: place)
      let machines = snapshot.machines(forHarness: runtime, modelId: model.id)
      if !machines.isEmpty {
        return WorkMentionConnection.formatCrossMachineBadge(machines)
      }
    }
    return "Sign in"
  }

  private var activePayer: WorkDraftPayer? {
    payers.listsPayers && selectedPresetId == nil ? payers.payer : nil
  }

  private func activeSelection(_ harness: ConnectionHarness) -> ConnectionSelection? {
    if let activePayer { return activePayer.harness == harness ? activePayer.selection : nil }
    // A DAEX Cloud chat with no choice of its own starts on the key that
    // Settings lets every Cloud chat use.
    guard payers.listsPayers, payers.openChat == nil, payers.place?.isCloud == true, launchAvailabilityMode == .chat, selectedPresetId == nil,
          currentProvider == harness.rawValue else { return nil }
    return payerView(harness)?.sources.first { $0.kind == .key }?.options
      .first { $0.kind == .key && $0.block == nil && !$0.manualOnly }?.selection
  }

  /// The source tabs of the agent page on screen. Nil on every other page.
  private var payerPage: WorkPayerHarness? {
    guard payers.listsPayers, !isSearching, case .providerGroup(let key, _) = effectiveSelection,
          let harness = ConnectionHarness(rawValue: key) else { return nil }
    return payerView(harness)
  }

  /// An agent's own models by provider, without the ones a saved connection serves.
  private func ownProviders(_ key: String) -> [WorkModelProvider] {
    let providers = scoped.ownGroups.first { $0.key == key }?.providers ?? []
    guard key == "opencode" else { return providers.filter { !$0.models.isEmpty } }
    return providers.compactMap { provider in
      if provider.key == "current:opencode", currentConsoleRow != nil { return nil }
      let models = provider.models.filter {
        openCodeRegistryParts($0.id)?.source.hasPrefix("daex-") != true && !payers.needsOpenCodeLogin($0.id)
      }
      return models.isEmpty ? nil : WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
    }
  }

  /// The tab an agent page shows: the one picked, this chat's own source, the
  /// default for new chats, then the sign-in, also when it can't run. Never a
  /// key nobody chose.
  private var activePayerTab: String? {
    guard let page = payerPage else { return nil }
    let tabs = providerTabs.map(\.key)
    if let selectedProviderTabKey, tabs.contains(selectedProviderTabKey) { return selectedProviderTabKey }
    if page.harness == .opencode, tabs.contains("current:opencode") { return "current:opencode" }
    let active = activeSelection(page.harness)
    for source in [active?.source, active == nil && page.harness != .opencode ? page.defaultSelection?.source : nil] {
      if let source, page.source(source) != nil { return Self.payerTab(source) }
    }
    if page.harness == .opencode {
      if payers.needsOpenCodeLogin(selectedModelId), let parts = openCodeRegistryParts(selectedModelId),
         page.source(parts.source)?.kind == .account { return Self.payerTab(parts.source) }
      let own = ownProviders(page.harness.rawValue)
      if let current = own.first(where: { provider in provider.models.contains { workModelIdsEquivalent($0.id, selectedModelId) } }) {
        return current.key
      }
      if let source = page.defaultSelection?.source, page.source(source) != nil { return Self.payerTab(source) }
      return own.first { $0.models.contains(where: \.isAvailable) }?.key ?? own.first?.key ?? tabs.first
    }
    return tabs.first
  }

  private var shownPayerSource: WorkPayerSource? {
    guard let page = payerPage, let tab = activePayerTab else { return nil }
    return page.sources.first { Self.payerTab($0.id) == tab }
  }

  private var shownPayer: WorkPayerOption? {
    guard let page = payerPage, let source = shownPayerSource else { return nil }
    let looked = shownPayers["\(page.harness.rawValue)|\(source.id)"]
    let active = activeSelection(page.harness)
    if page.harness == .opencode, source.options.contains(where: { $0.api?.openCodeConsole == true }) {
      // A missing or replaced key must not silently open another payer's rows.
      let current = active?.source == source.id ? active : nil
      let saved = page.defaultSelection?.source == source.id ? page.defaultSelection : nil
      if let choice = looked ?? current ?? page.preferred[source.id] ?? saved {
        return source.options.first { choice.matches($0.selection) }
          ?? source.options.first { $0.block?.kind == .missing && $0.selection.id == choice.id }
      }
      return source.options.count == 1 ? source.options.first : nil
    }
    if let looked {
      if let match = source.options.first(where: { $0.selection.id == looked.id }) { return page.checked(looked, match) }
      let optionKind: WorkPayerOption.Kind = looked.id.hasPrefix("account:") ? .account : looked.id.hasPrefix("api:") ? .api : .key
      let noun = optionKind == .account ? "account" : "key"
      return WorkPayerOption(
        harness: page.harness, kind: optionKind, selection: looked, sourceLabel: source.label,
        label: "Removed \(noun)",
        block: WorkPayerBlock(
          kind: .missing,
          reason: "The \(noun) you chose for \(source.label) is no longer here. Choose another one."
        )
      )
    }
    return page.opening(source, active: active)
  }

  private func allowedConsoleModel(_ model: WorkModelOption) -> Bool {
    (runtimeProviderLock == nil || runtimeProviderLock == "opencode")
      && (modelFilter?(model) ?? true) && (availableModelIds?.contains(model.id) ?? true)
  }

  private var currentConsoleRow: WorkModelOption? {
    guard selectedRuntimeProvider == "opencode", WorkConsoleInventory.requiresPayer(selectedModelId),
          let active = activeSelection(.opencode), let option = payerView(.opencode)?.option(active),
          active.matches(option.selection), let row = consoleInventory.row(selectedModelId, for: option),
          allowedConsoleModel(row) else { return nil }
    return row
  }

  private func apiRows(_ payer: WorkPayerOption) -> [WorkModelOption] {
    let cli = launchAvailabilityMode == .cli
    guard payer.api?.openCodeConsole == true else { return WorkModelOption.rows(of: payer, cli: cli) }
    return consoleInventory.rows(of: payer, cli: cli).filter(allowedConsoleModel)
  }

  private func payerPageRows(_ key: String) -> [WorkModelOption] {
    guard let page = payerPage else { return [] }
    let own = ownProviders(key)
    guard shownPayerSource != nil else {
      let tab = activePayerTab
      return own.first { $0.key == tab }?.models ?? []
    }
    guard let payer = shownPayer else {
      if shownPayerSource?.kind == .api || page.harness == .opencode { return [] }
      // The accounts were not read. A pick then names none, as the computer's
      // own default does; with another default saved, nothing can be picked.
      return own.flatMap(\.models)
    }
    if payer.kind == .api { return apiRows(payer) }
    if page.harness == .opencode {
      let providers = scoped.ownGroups.first { $0.key == key }?.providers ?? []
      return providers.flatMap(\.models).filter { payer.supports($0) }
        .map { named($0, payer: payer, in: page, label: false) }
    }
    return own.flatMap(\.models).filter { payer.supports($0) }
      .map { named($0, payer: payer, in: page, label: false) }
  }

  private func named(_ model: WorkModelOption, payer: WorkPayerOption, in view: WorkPayerHarness, label: Bool) -> WorkModelOption {
    var row = model
    row.payer = payer
    row.payerLabel = label ? view.routeLabel(payer) : nil
    // A usable key runs the agent's models without its sign-in.
    if payer.kind == .key, payer.block == nil { row.isAvailable = true }
    return row
  }

  /// A favorite saves only a registry ID. Expand it into explicitly labeled
  /// choices instead of guessing which key owned it, even when it was recent.
  private func savedRows(_ ids: [String]) -> [WorkModelOption] {
    let lookup = scoped
    let models = ids.compactMap { lookup[$0] }
    guard payers.listsPayers, ids.contains(where: WorkConsoleInventory.requiresPayer) else {
      return mixedPayerRows(models)
    }
    var rows = mixedPayerRows(models)
    if let view = payerView(.opencode) {
      for option in view.sources.flatMap(\.options) where option.api?.openCodeConsole == true {
        rows += apiRows(option).filter { ids.contains($0.id) }.map { named($0, payer: option, in: view, label: true) }
      }
    }
    let byId = Dictionary(grouping: rows, by: \.id)
    return ids.flatMap { byId[$0] ?? [] }
  }

  /// Rows of a page that mixes agents, each with the payer a press uses.
  private func mixedPayerRows(_ models: [WorkModelOption], search: Bool = false) -> [WorkModelOption] {
    guard payers.listsPayers else { return models }
    var views: [ConnectionHarness: WorkPayerHarness] = [:]
    for harness in ConnectionHarness.allCases { views[harness] = payerView(harness) }
    let payerOf = views.mapValues { $0.mixed(active: activeSelection($0.harness)) }
    var connections: [String: (row: WorkModelOption, view: WorkPayerHarness)] = [:]
    for source in views[.opencode]?.sources ?? [] {
      for option in source.options where option.kind == .api && option.api?.openCodeConsole != true {
        for row in apiRows(option) { connections[row.id] = views[.opencode].map { (row: row, view: $0) } }
      }
    }
    var rows = models.compactMap { model -> WorkModelOption? in
      guard !workIsAdeFreeModel(model.id), let harness = ConnectionHarness(rawValue: runtimeProvider(for: model)), let view = views[harness] else { return model }
      if harness == .opencode {
        guard !WorkConsoleInventory.requiresPayer(model.id) else { return nil }
        if payers.needsOpenCodeLogin(model.id) {
          guard let parts = openCodeRegistryParts(model.id), let source = view.source(parts.source),
                let login = view.opening(source, active: activeSelection(.opencode)),
                login.kind == .account, login.supports(model) else { return nil }
          return named(model, payer: login, in: view, label: true)
        }
        guard openCodeRegistryParts(model.id)?.source.hasPrefix("daex-") == true else { return model }
        guard !search, let connection = connections[model.id], let payer = connection.row.payer else { return nil }
        return named(connection.row, payer: payer, in: connection.view, label: true)
      }
      guard let payer = payerOf[harness] ?? nil else { return model }
      guard payer.supports(model) else { return nil }
      return named(model, payer: payer, in: view, label: true)
    }
    guard search else { return rows }
    for harness in ConnectionHarness.allCases where runtimeProviderLock == nil || runtimeProviderLock == harness.rawValue {
      guard let view = views[harness] else { continue }
      for source in view.sources {
        for option in source.options where option.kind == .api {
          rows += apiRows(option).map { (model: WorkModelOption) -> WorkModelOption in
            var row = named(model, payer: option, in: view, label: true)
            row.payerLabel = "\(harness.label) · \(view.routeLabel(option))"
            return row
          }
        }
      }
    }
    return rows
  }

  private func showCurrentSelection() {
    selectedModelId = currentModelId
    selectedRuntimeProvider = currentProvider
    selectedReasoningEffort = currentReasoningEffort
    selectedCodexFastMode = currentCodexFastMode
    selectedCopilotContextTier = currentCopilotContextTier
    selectedCopilotAutoTier = currentCopilotAutoTier
  }

  /// Whether a press on the row can name who pays. False opens the page that says why.
  private func canPick(_ model: WorkModelOption) -> Bool {
    needsLivePayer = false
    if !model.isDirectConnectionModel, WorkConsoleInventory.requiresPayer(model.id) {
      guard let payer = model.payer, allowedConsoleModel(model),
            let live = payerView(.opencode)?.option(payer.selection),
            live.selection.matches(payer.selection), consoleInventory.row(model.id, for: live) != nil else { return false }
      if live.stop != nil { explain(live); return false }
    }
    if let payer = model.payer {
      if payer.harness == .opencode, payer.kind == .account {
        guard let current = payerView(.opencode)?.option(payer.selection),
              current.selection == payer.selection, current.supports(model) else { return false }
        if current.stop != nil { explain(current); return false }
      }
      guard payer.stop == nil, payer.supports(model) else {
        explain(payer)
        return false
      }
      return true
    }
    if payers.needsOpenCodeLogin(model.id) { return false }
    // A sleeping Cloud chat can hold a model, but the next send cannot
    // carry the key needed to move into a Claude or Codex chat.
    let target = runtimeProvider(for: model)
    if existingCloudChat, payers.place?.isCloud != true, target != currentProvider,
       target == "claude" || target == "codex" {
      needsLivePayer = true
      return false
    }
    // An unread account list must not make a Cloud plan selectable from
    // search or recents. Its page explains the CLI and offers the key tab.
    if payers.openChat != nil, payers.place?.isCloud == true,
       let harness = ConnectionHarness(rawValue: runtimeProvider(for: model)), harness == .claude || harness == .codex {
      searchText = ""
      userPickedRail = true
      selection = .providerGroup(key: harness.rawValue, label: harness.label)
      selectedProviderTabKey = Self.payerTab(harness.accountSource)
      return false
    }
    // The sign-in page before its accounts are read, with a saved default: the
    // default would take a pick made here.
    if let source = shownPayerSource, source.options.isEmpty, let block = source.block { return block.kind == .mode }
    return true
  }

  private func explain(_ payer: WorkPayerOption) {
    ADEHaptics.light()
    searchText = ""
    userPickedRail = true
    selection = .providerGroup(key: payer.harness.rawValue, label: payer.harness.label)
    selectedProviderTabKey = Self.payerTab(payer.selection.source)
    shownPayers["\(payer.harness.rawValue)|\(payer.selection.source)"] = payer.selection
  }

  private func isCurrentRow(_ model: WorkModelOption) -> Bool {
    guard payers.listsPayers, let harness = ConnectionHarness(rawValue: runtimeProvider(for: model)) else {
      return workModelIdsEquivalent(model.id, selectedModelId)
    }
    let active = activeSelection(harness)
    guard let payer = model.payer else {
      return activePayer?.isDirect != true && workModelIdsEquivalent(model.id, selectedModelId)
    }
    if payer.api?.openCodeConsole == true {
      return model.id == selectedModelId && active?.matches(payer.selection) == true
    }
    if payer.kind == .api { return model.id == selectedModelId && active.map { runs($0, payer.selection) } == true }
    guard activePayer?.isDirect != true, workModelIdsEquivalent(model.id, selectedModelId) else { return false }
    guard let active else { return payer.kind == .account && payer.isDefaultAccount && selectedRuntimeProvider == harness.rawValue }
    return runs(active, payer.selection)
  }

  /// An open chat's computer can leave its key's version out: the key still marks its row.
  /// When a version is present, a rotated key must not read as the active one.
  private func runs(_ active: ConnectionSelection, _ shown: ConnectionSelection) -> Bool {
    if active.matches(shown) { return true }
    return payers.openChat != nil && active.keyVersion == nil
      && active.id == shown.id && active.source == shown.source
  }

  /// A missing listing is not a sign-in failure. Never suggest logging in
  /// on the computer or silently replacing a previously selected key.
  private var consoleEmpty: AnyView? {
    guard let source = shownPayerSource, source.options.contains(where: { $0.api?.openCodeConsole == true }) else { return nil }
    let checking = payers.reading || (consoleScope != nil && loadedConsoleScope != consoleScope)
    let missing = shownPayer == nil || shownPayer?.block?.kind == .missing
    let message: String
    if missing { message = "Choose a key to see its models." }
    else if checking { message = "Checking OpenCode models…" }
    else if !consoleInventory.hasListing { message = "Couldn’t check OpenCode models." }
    else { message = "No saved models listed for this plan." }
    return AnyView(VStack(spacing: 8) {
      Text(message).font(.callout).multilineTextAlignment(.center)
      if !checking, !missing {
        Button("Retry") { consoleRetryNonce &+= 1 }
      }
    }.padding().frame(maxWidth: .infinity, maxHeight: .infinity))
  }

  /// The computer that can read the agents' own keys. A personal-computer chat
  /// uses the host that reported that computer's key, including a local key that differs.
  private var apiKeysHost: ProviderAccountsHost? {
    if payers.place?.isCloud != true, let host = payers.keyHost { return host }
    if syncService.providerAccountsConnected, syncService.supportsRemoteAction("ai.listAccountProviderApiKeys") {
      return syncService
    }
    return payers.keyHost
  }

  /// A ready key says "Use …". A missing or blocked key names the one fix.
  private func keyBannerAction(_ page: WorkPayerHarness, source: WorkPayerSource) -> (label: String, action: () -> Void)? {
    guard source.kind == .account else { return nil }
    let block = shownPayer?.block ?? source.block
    guard block?.kind == .mode || block?.kind == .cliOnly else { return nil }
    if let key = page.sources.first(where: { $0.kind == .key }) {
      // The agent's own key, not another key that shares its tab.
      let option = key.options.first { $0.kind == .key }
      if let option, option.block == nil, option.selection.keyVersion != nil {
        return ("Use \(key.label)", { selectedProviderTabKey = Self.payerTab(key.id) })
      }
      if let option, let label = option.block?.actionLabel, option.block?.kind != .checking {
        return (label, { openPayerFix(page, source: key, option: option) })
      }
    }
    guard let provider = page.addKey else { return nil }
    return (WorkPayerBlock.addApiKey, { presentApiKeys(native: provider) })
  }

  /// A key opens its own sheet on the API keys page. On/off and other blocks stay in Settings.
  private func openPayerFix(_ page: WorkPayerHarness, source: WorkPayerSource, option: WorkPayerOption?) {
    let block = option?.block ?? source.block
    if source.kind == .key, block?.kind != .off,
       let provider = NativeApiKeyProvider(rawValue: source.id), provider != .copilot {
      presentApiKeys(native: provider)
      return
    }
    if page.harness == .opencode, block?.kind == .missing, option == nil,
       source.id == "opencode" || source.id == "opencode-go" {
      presentApiKeys(console: true)
      return
    }
    let sync = syncService
    dismiss()
    // Settings can't open over a sheet that still closes.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { sync.settingsPresented = true }
  }

  private func presentApiKeys(native: NativeApiKeyProvider? = nil, console: Bool = false) {
    apiKeysRequest = WorkApiKeysRequest(
      native: native, console: console, forCloud: payers.place?.isCloud == true,
      placeName: payers.place?.name, scopeKey: payers.place?.machineKey
    )
  }

  /// When the user picks a valid, unblocked account or key in `WorkPayerBar`
  /// while the currently active model is already listed under that payer,
  /// commit it immediately (without dismissing the sheet) so closing the picker
  /// doesn't leave Send blocked on a stale payer.
  private func commitShownPayerIfActiveModelMatches(_ option: WorkPayerOption, in page: WorkPayerHarness) {
    let key = page.harness.rawValue
    let rows: [WorkModelOption]
    if option.kind == .api {
      rows = apiRows(option)
    } else if page.harness == .opencode {
      let providers = scoped.ownGroups.first { $0.key == key }?.providers ?? []
      rows = providers.flatMap(\.models).filter { option.supports($0) }
        .map { named($0, payer: option, in: page, label: false) }
    } else {
      rows = ownProviders(key).flatMap(\.models).filter { option.supports($0) }
        .map { named($0, payer: option, in: page, label: false) }
    }
    guard let match = workModelPickerRowToCommitOnPayerChange(
      option: option,
      rowsForOption: rows,
      selectedModelId: selectedModelId,
      selectedRuntimeProvider: selectedRuntimeProvider,
      isDirectActive: activePayer?.isDirect == true,
      pickerMode: pickerMode,
      isBusy: isBusy
    ) else { return }
    guard match.isDirectConnectionModel || !opensFreeModelsLock(match), canPick(match) else { return }
    if !match.isDirectConnectionModel, workIsAdeFreeModel(match.id), accountStore.account?.freeModels?.granted != true {
      return
    }
    selectedModelId = match.id
    selectedRuntimeProvider = runtimeProvider(for: match)
    emitSelection(match)
  }

  /// Live Grok Build billing state shown on the Grok Build page for an existing
  /// chat on its own live computer (mirrors Desktop `GrokBillingControl`).
  private var grokBillingState: WorkGrokBillingState? {
    guard !isSearching, onSelectGrokBilling != nil,
          case .providerGroup(let key, _) = effectiveSelection, key == "grok" else { return nil }
    return payers.grokBillingState()
  }

  /// Target Grok Build model ID for an immediate billing toggle on an open Grok chat.
  private var grokBillingTargetModelId: String? {
    if providerFamilyKey(selectedRuntimeProvider) == "grok", !selectedModelId.isEmpty {
      return selectedModelId
    }
    if let openChat = payers.openChat, openChat.provider == "grok", !openChat.modelId.isEmpty {
      return openChat.modelId
    }
    return visibleModels.first(where: \.isAvailable)?.id
  }

  /// The account or key of the tab on screen, who it bills, and why it can't start a chat.
  @ViewBuilder
  private var payerBar: some View {
    if let page = payerPage, let source = shownPayerSource {
      WorkPayerBar(
        source: source, shown: shownPayer,
        onShow: { next in
          shownPayers["\(page.harness.rawValue)|\(source.id)"] = next.selection
          commitShownPayerIfActiveModelMatches(next, in: page)
        },
        onShowKey: keyBannerAction(page, source: source),
        onRetryMachineMetadata: {
          Task { await payers.refreshMachineMetadata(using: syncService, force: true) }
        },
        onSettings: { openPayerFix(page, source: source, option: shownPayer) }
      )
      .padding(.horizontal, 12)
      .padding(.bottom, 8)
    } else if let page = payerPage, let provider = page.addKey,
              !page.sources.contains(where: { $0.kind == .key }) {
      // The empty key tab is gone. A personal-computer chat still needs a way to add the key.
      Button(WorkPayerBlock.addApiKey) { presentApiKeys(native: provider) }
        .font(.caption.weight(.semibold))
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    } else if let grokState = grokBillingState, let onSelectGrokBilling {
      let stagedState = grokState.resolveStaged(stagedGrokBilling)
      let selectedMode: WorkGrokBillingBar.SelectedMode = {
        switch stagedState {
        case .account: return .account
        case .key: return .key
        case .staleKey: return .none
        case .none: return grokState.activeKey ? .key : .account
        }
      }()
      let staleNotice: String? = {
        if case .staleKey(let message) = stagedState { return message }
        return nil
      }()
      WorkGrokBillingBar(
        selectedMode: selectedMode,
        staleNotice: staleNotice,
        keyStatus: grokState.keyStatus,
        isCloud: grokState.isCloud,
        isBusy: isBusy,
        onSelectAccount: {
          let conn = ChatSessionConnection(id: "account:grok")
          if payers.openChat?.provider == "grok", let targetModel = grokBillingTargetModelId {
            stagedGrokBilling = nil
            onSelectGrokBilling(conn, targetModel, nil)
          } else {
            stagedGrokBilling = conn
          }
        },
        onSelectKey: { version in
          let conn = ChatSessionConnection(id: "key:\(NativeApiKeyProvider.xai.rawValue):default", keyVersion: version)
          if payers.openChat?.provider == "grok", let targetModel = grokBillingTargetModelId {
            stagedGrokBilling = nil
            onSelectGrokBilling(conn, targetModel, nil)
          } else {
            stagedGrokBilling = conn
          }
        },
        onSettings: {
          let sync = syncService
          dismiss()
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { sync.settingsPresented = true }
        }
      )
      .padding(.horizontal, 12)
      .padding(.bottom, 8)
    } else if activePayerTab == "current:opencode" {
      Text("Current chat only. Access unverified.")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }
  }

  private func filteredProviders(for group: WorkModelCatalogGroup?) -> [WorkModelProvider] {
    guard let group else { return [] }
    let providers = group.providers.filter { !$0.models.isEmpty }
    guard providers.count > 1 else { return providers }
    let activeKey = selectedProviderTabKey
      ?? providers.first(where: { provider in provider.models.contains(where: { workModelIdsEquivalent($0.id, selectedModelId) }) })?.key
      ?? providers.first(where: { provider in provider.models.contains(where: { $0.isAvailable }) })?.key
      ?? providers.first?.key
    guard let activeKey else { return providers }
    return providers.filter { $0.key == activeKey }
  }

  private func catalogGroupContaining(modelId: String) -> String? {
    if let activePayer, activePayer.isApi { return activePayer.harness.rawValue }
    // An API connection's model is on two pages; its own one opens.
    if !payers.listsPayers, scoped[modelId]?.apiKeyTested == true, railGroups.contains(where: { $0.key == workApiKeysGroupKey }) {
      return workApiKeysGroupKey
    }
    for group in railGroups {
      for provider in group.providers {
        if provider.models.contains(where: { workModelIdsEquivalent($0.id, modelId) }) {
          return group.key
        }
      }
    }
    return nil
  }

  private func runtimeProvider(for model: WorkModelOption) -> String {
    if let payer = model.payer { return payer.harness.rawValue }
    if workIsAdeFreeModel(model.id) {
      return "opencode"
    }
    if let group = catalog.first(where: { group in
      group.providers.contains { provider in
        provider.models.contains { $0.id == model.id }
      }
    }) {
      if group.key == "lmstudio" || group.key == "ollama" {
        return "opencode"
      }
      return group.key
    }
    let fallback = workModelCatalogGroupKey(for: model.id, currentProvider: currentProvider)
    return fallback == "lmstudio" || fallback == "ollama" ? "opencode" : fallback
  }

  private func groupLabel(_ group: WorkModelCatalogGroup) -> String {
    group.displayName
  }

  // MARK: Subviews

  @ViewBuilder
  private var selectionStatus: some View {
    if isBusy {
      ProgressView("Applying change…")
        .controlSize(.small)
        .font(.footnote)
        .frame(minHeight: 44)
    } else if needsLivePayer {
      Text("Reconnect to choose a key for this model.")
        .font(.footnote)
        .padding(.horizontal)
    } else if let selectionFailure {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 2) {
          if let retryLabel {
            Text(retryLabel)
              .font(.footnote.weight(.semibold))
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Text(selectionFailure)
            .font(.footnote)
            .lineLimit(3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if let retrySelection {
          Button("Retry", action: retrySelection)
            .font(.footnote.weight(.semibold))
            .frame(minWidth: 44, minHeight: 44)
            .layoutPriority(1)
        }
      }
      .padding(.horizontal)
      .frame(minHeight: 44)
    }
  }

  @ViewBuilder
  private var topControlBar: some View {
    VStack(spacing: 10) {
      HStack(spacing: 10) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
          TextField(
            pickerMode == .tag ? "Search models to tag…" : "Search models…",
            text: $searchText,
            prompt: Text(pickerMode == .tag ? "Search models to tag…" : "Search models…")
              .foregroundStyle(ADEColor.textSecondary)
          )
          .textFieldStyle(.plain)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
          if !searchText.isEmpty {
            Button {
              searchText = ""
            } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.subheadline)
                .foregroundStyle(ADEColor.textMuted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear search")
          }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .adeKitCard(padding: nil)

        Button {
          dismiss()
        } label: {
          ADEKitCircleIcon(systemImage: "xmark")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Close")
      }
    }
    .padding(.horizontal, 14)
    .padding(.top, 18)
    .padding(.bottom, 12)
  }

  @ViewBuilder
  private var currentModelBar: some View {
    if pickerMode == .tag {
      HStack(spacing: 8) {
        Image(systemName: "at")
          .font(.footnote.weight(.bold))
          .foregroundStyle(ADEColor.purpleAccent)
        Text("Tap a model to insert as a @ tag. Active chat model stays unchanged.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
    } else {
      let model = selectedModel
      ModelPickerCurrentModelBar(
        model: model,
        fallbackName: workKnownModelDisplayName(selectedModelId) ?? workPrettyModelNameFromId(selectedModelId),
        provider: model.map(runtimeProvider(for:)) ?? selectedRuntimeProvider,
        reasoningEffort: selectedReasoningEffort,
        fastModeEnabled: selectedCodexFastMode,
        messageActions: messageActions
      )
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
    }
  }

  @ViewBuilder
  private var loadingState: some View {
    ADELoadingStateView(
      title: cloudCatalog == nil ? "Loading models from the paired machine…" : "Loading \(Brand.cloudName)’s models…"
    )
  }

  private func cloudCatalogErrorState(_ message: String) -> some View {
    catalogErrorState(title: "Couldn't load \(Brand.cloudName)'s models.", message: message)
  }

  private func machineCatalogErrorState(_ message: String) -> some View {
    catalogErrorState(title: "Couldn't load that computer's models.", message: message)
  }

  private func catalogErrorState(title: String, message: String) -> some View {
    ScrollView {
      ADEEmptyStateView(symbol: "exclamationmark.icloud", title: title, message: message, tint: ADEColor.warning) {
        Button("Retry") {
          retryCatalog()
        }
        .buttonStyle(ADEKitButtonStyle())
      }
      .padding(16)
    }
    .defaultScrollAnchor(.center, for: .alignment)
  }

  @ViewBuilder
  private var catalogEmptyState: some View {
    let piSelected = providerFamilyKey(currentProvider) == "pi"
    ScrollView {
      ADEEmptyStateView(
        symbol: piSelected ? "terminal.fill" : "tray",
        title: piSelected ? "No Pi models are available yet." : "No models are currently available.",
        message: piSelected
          ? "Use Pi’s native /login or configure a Pi provider on the paired machine, then reopen the picker."
          : "Connect a provider on the paired machine or load a local model provider, then reopen the picker."
      )
      .padding(16)
    }
    .defaultScrollAnchor(.center, for: .alignment)
  }

  /// The machine's saved Custom harnesses, drawn like model rows. Selecting one
  /// hands the preset id to the caller's launch, which the host resolves
  /// against its own key and config stores — the secret never leaves the
  /// machine.
  @ViewBuilder
  private var customHarnessPane: some View {
    let presets = visibleHarnessPresets
    ScrollView {
      if presets.isEmpty {
        ADEEmptyStateView(
          symbol: "slider.horizontal.3",
          title: isSearching ? "No custom harnesses match." : "No custom harnesses on this machine.",
          message: isSearching ? "Try a different name." : "Create one on the paired machine in Settings → Custom providers."
        )
        .padding(12)
      } else {
        ADEDividedLazyRows(items: presets, id: \.id) { preset in
          customHarnessRow(preset)
        }
        .adeKitCard(padding: nil)
        .padding(12)
      }
    }
    .defaultScrollAnchor(presets.isEmpty ? .center : .top, for: .alignment)
    .scrollIndicators(.hidden)
  }

  @ViewBuilder
  private func customHarnessRow(_ preset: SyncMachineInventoryPreset) -> some View {
    let harnessLabel = workHarnessPresetBodyLabel(preset.harness)
    let modelLabel = workPrettyModelNameFromId(preset.model) ?? preset.model
    let isSelected = preset.id == selectedPresetId
    Button {
      guard preset.bound else { return }
      onSelectPreset?(preset)
      dismiss()
    } label: {
      HStack(spacing: 10) {
        WorkHarnessPresetMark(logo: preset.logo, accentColor: preset.accentColor, size: 22)
        VStack(alignment: .leading, spacing: 2) {
          Text(preset.name)
            .font(.subheadline.weight(isSelected ? .semibold : .medium))
            .foregroundStyle(preset.bound ? ADEColor.textPrimary : ADEColor.textMuted)
            .lineLimit(1)
          Text("\(harnessLabel) · \(modelLabel)")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
        Spacer(minLength: 6)
        if !preset.bound {
          Text("Set up on the machine")
            .font(.caption2)
            .foregroundStyle(ADEColor.warningText)
            .lineLimit(1)
        } else if isSelected {
          Image(systemName: "checkmark")
            .font(.caption.weight(.bold))
            .foregroundStyle(ADEColor.accentText)
        } else {
          Image(systemName: "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(isSelected ? ADEColor.accent.opacity(0.08) : Color.clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
    .disabled(!preset.bound)
    .accessibilityLabel(
      "\(preset.name), \(harnessLabel), \(modelLabel)"
        + (preset.bound ? "" : ", unavailable on this machine")
    )
    .accessibilityHint(preset.bound ? "Starts the chat with this custom harness." : "")
  }

  private var selectedModel: WorkModelOption? {
    let lookup = scoped
    let id = selectedModelId
    if selectedRuntimeProvider == "opencode", WorkConsoleInventory.requiresPayer(id) {
      return currentConsoleRow ?? lookup[id]
    }
    if selectedRuntimeProvider == "opencode", payers.needsOpenCodeLogin(id), let model = lookup[id] {
      return mixedPayerRows([model]).first
    }
    if let activePayer, activePayer.isApi, let option = payerView(activePayer.harness)?.option(activePayer.selection) {
      return apiRows(option).first { $0.id == id }
    }
    return lookup[id] ?? lookup.models.first { workModelIdsEquivalent($0.id, id) }
  }

  // MARK: Behavior

  @MainActor
  private func retryCatalog() {
    guard !isLoadingCatalog else { return }
    catalogRetryNonce &+= 1
  }

  /// Loads the base catalog and, once it succeeds, refreshes the selected
  /// provider group plus any unlisted probe-only providers. Shared by initial
  /// open, manual Retry, and reconnect so a recovered load never stays missing
  /// probe-only groups.
  @MainActor
  private func loadAndRefreshCatalog() async {
    let loaded = await loadLiveCatalog()
    pickInitialSelectionIfNeeded()
    guard loaded else { return }
    if case .providerGroup(let key, _) = selection {
      guard await refreshCatalog(for: key) else { return }
    }
    // The host lists a provider whose models come from its own CLI or a
    // probe (OpenCode, Droid, Pi, the ACP providers…) only once it
    // has read them. A group that is not listed has no tile to tap, so its
    // per-group refresh never runs: ask for each missing one here. One at a
    // time, so the last catalog applied is the most complete. An OpenCode
    // group with only the chat's own DAEX Free Model has no tile either.
    if cloudCatalog == nil {
      for key in Self.refreshableGroupKeys where rawCatalogGroups?.contains(where: { $0.key == key && $0.withoutAdeFreeModels != nil }) != true {
        guard !Task.isCancelled else { return }
        guard await refreshCatalog(for: key) else { break }
      }
    }
  }

  @MainActor
  @discardableResult
  private func loadLiveCatalog() async -> Bool {
    if let cloudCatalog {
      await loadCloudCatalog(cloudCatalog)
      return true
    }
    let scope = catalogMachineKey
    isLoadingCatalog = true
    // A late answer for another machine or project neither lists its models
    // nor ends the newer read's progress.
    defer { if loadedCatalogMachineKey == scope { isLoadingCatalog = false } }

    if commandScope == .project, !catalogFromOtherLink, rawCatalogGroups == nil, let cached = syncService.cachedChatModelCatalog(project: catalogProject) {
      apply(hostCatalog: cached)
    }

    machineCatalogError = nil
    do {
      let hostCatalog: AgentChatModelCatalog
      do {
        hostCatalog = try await modelCatalog(mode: "cached")
      } catch where isSyncRequestTimeoutError(error) && !Task.isCancelled {
        // A computer still opening the project answers the second read.
        hostCatalog = try await modelCatalog(mode: "cached")
      }
      guard !Task.isCancelled, loadedCatalogMachineKey == scope else { return false }
      apply(hostCatalog: hostCatalog)
      return true
    } catch {
      guard !Task.isCancelled, loadedCatalogMachineKey == scope else { return false }
      CrashReporting.breadcrumb("model-picker", message: "catalog read failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      machineCatalogError = error.localizedDescription
      return false
    }
  }

  /// One thing `loadCloudCatalog` waits for.
  private enum CloudListArrival {
    /// The models the chat's computer saved; nil when it saved none.
    case saved(CloudSavedModelsCompact?)
    /// DAEX Cloud's own list.
    case cloudList
    /// That read ended, with the account's sign-ins.
    case account
    /// The saved models take too long: DAEX Cloud's list shows meanwhile.
    case waitOver
  }

  /// DAEX Cloud's list, and for a chat whose computer is not awake the models
  /// that computer saved: this phone's copy at once, then a newer one when the
  /// account server has it. With no copy here, the saved list shows as soon as
  /// it arrives; 0.8 s after the picker opened, DAEX Cloud's list shows until
  /// then. Every read and the wait start together, and end with the page.
  @MainActor
  private func loadCloudCatalog(_ given: CloudModelCatalog) async {
    let launches = AccountCloudLaunchStore.shared
    let atRest = CloudAtRestStore.shared
    let sync = syncService
    let computer = restingCloudChatId.flatMap { sync.restingCloudMentionAddress(sessionId: $0) }
    cloudCatalogError = nil
    isLoadingCatalog = given.providers.isEmpty
    guard computer != nil || given.providers.isEmpty else {
      showCloudCatalog(saved: nil, cloud: given)
      return
    }

    // DAEX Cloud's list can restart this load when it arrives. The wait does not start again with it.
    let waitEnds = savedModelsWaitEnds ?? .now + .milliseconds(800)
    savedModelsWaitEnds = waitEnds
    var saved: CloudSavedModelsCompact?
    if let computer {
      // A key saved on another device since the last read adds its provider's other models.
      launches.signInsMayHaveChanged()
      saved = await atRest.heldSavedModels(machineKey: computer.machineKey, projectKey: computer.projectKey)
      guard showsCloudCatalog else { return }
    }
    var waitsForSaved = computer != nil && saved == nil
    func cloud() -> CloudModelCatalog? { given.providers.isEmpty ? launches.catalog : given }
    func showWhatIsHere() {
      guard saved != nil || (!waitsForSaved && cloud() != nil) else { return }
      showCloudCatalog(saved: saved, cloud: cloud())
    }
    showWhatIsHere()

    await withTaskGroup(of: CloudListArrival.self) { group in
      var reads = 1
      group.addTask {
        await launches.loadCatalogIfNeeded(using: sync)
        return .account
      }
      if cloud() == nil {
        // On its own: the read above also waits for the sign-ins.
        group.addTask {
          await launches.catalogArrives()
          return .cloudList
        }
      }
      if let computer {
        reads += 1
        group.addTask {
          .saved(await atRest.savedModels(machineKey: computer.machineKey, projectKey: computer.projectKey, using: sync))
        }
      }
      if waitsForSaved {
        group.addTask {
          try? await Task.sleep(until: waitEnds, clock: .continuous)
          return .waitOver
        }
      }
      for await arrival in group {
        guard showsCloudCatalog else { break }
        switch arrival {
        case .saved(let models):
          saved = models
          waitsForSaved = false
          reads -= 1
        case .account:
          reads -= 1
        case .waitOver:
          waitsForSaved = false
        case .cloudList:
          break
        }
        showWhatIsHere()
        if reads == 0 { break }
      }
      group.cancelAll()
    }

    guard showsCloudCatalog else { return }
    isLoadingCatalog = false
    if saved == nil, cloud() == nil {
      cloudCatalogError = launches.catalogError ?? "Check your connection, then try again."
    }
  }

  /// A read for this page still has a page to show in: it is open, and its computer did not wake meanwhile.
  private var showsCloudCatalog: Bool {
    !Task.isCancelled && loadedCatalogMachineKey == "cloud"
  }

  @MainActor
  private func showCloudCatalog(saved: CloudSavedModelsCompact?, cloud: CloudModelCatalog?) {
    let list = restingCloudChatId == nil ? cloud ?? .pending : workRestingCloudCatalog(
      saved: saved,
      cloud: cloud,
      signIns: AccountCloudLaunchStore.shared.accountSignIns?.signIns ?? [],
      currentModelId: currentModelId,
      currentProvider: currentProvider
    )
    let groups = workModelCatalogGroups(cloudCatalog: list)
    cloudFreeEntries = workCloudFreeEntries(list).filter { !WorkConsoleInventory.requiresPayer($0.key) }
    if rawCatalogGroups != groups { setHostGroups(groups) }
    pickInitialSelectionIfNeeded()
  }

  /// Reads the chat machine's free-models status. A machine with nothing
  /// signed in moves the picker to the Free page, unless the person already
  /// picked a rail entry.
  @MainActor
  private func loadFreeStatus() async {
    guard let host = freeModelsHost else {
      freeStatus = nil
      return
    }
    let status = await WorkFreeModelsStatusStore.shared.status(for: host)
    guard !Task.isCancelled else { return }
    freeStatus = status
    // Also with no main catalog: the Free page then is the only page.
    if status?.nothingSignedIn == true, !userPickedRail, showsFreeEntry {
      selection = .free
    }
  }

  /// Runs while the Free page shows with nothing listed.
  private var freeSetupTaskKey: String {
    let empty = effectiveSelection == .free && scopedFreeGroups.isEmpty && !isSearching
    return empty ? "free-empty:\(freeModelsHost.map { WorkFreeModelsStatusStore.key(for: $0) } ?? "")" : "free-listed"
  }

  @MainActor
  private func checkFreeSetupIfNeeded() async {
    guard effectiveSelection == .free, scopedFreeGroups.isEmpty, !isSearching else {
      return
    }
    switch freeSetup.phase {
    case .idle, .unsupported:
      await freeSetup.check(host: freeModelsHost, onReady: refreshFreeCatalog)
    default:
      break
    }
  }

  /// OpenCode is ready on the machine: read its models now, not when the
  /// cached catalog next goes stale.
  @MainActor
  private func refreshFreeCatalog() async {
    guard cloudCatalog == nil else { return }
    let scope = catalogMachineKey
    let host = freeModelsHost
    freeCatalogRefreshing = true
    defer { freeCatalogRefreshing = false }
    if separateFreeModelsHost != nil {
      guard await loadSeparateFreeCatalog(mode: "force", refreshProvider: "opencode") else { return }
    } else {
      do {
        let fresh = try await modelCatalog(mode: "force", refreshProvider: "opencode")
        guard !Task.isCancelled, loadedCatalogMachineKey == scope, catalogMachineKey == scope else { return }
        apply(hostCatalog: fresh)
      } catch {
        if !workModelPickerShouldStopRefresh(error, taskCancelled: Task.isCancelled) {
          CrashReporting.capture(error, context: ["area": "model_picker.free_refresh"], withText: false)
        }
        return
      }
    }
    // The New Chat page tries its free default again with the new list. A
    // read that failed, or one for another machine, has no new list.
    if let host { WorkFreeModelsStatusStore.shared.freeCatalogDidRefresh(for: host) }
  }

  /// Reads the free machine's catalog when it is not the main catalog's
  /// machine. A failed read keeps what the page lists now. True when the
  /// page lists the answer.
  @MainActor
  @discardableResult
  private func loadSeparateFreeCatalog(mode: String, refreshProvider: String? = nil) async -> Bool {
    guard let host = separateFreeModelsHost else {
      freeHostCatalogGroups = nil
      return false
    }
    let key = WorkFreeModelsStatusStore.key(for: host)
    let read: AgentChatModelCatalog?
    do {
      read = try await workReadModelCatalog(on: host, mode: mode, refreshProvider: refreshProvider)
    } catch {
      if !workModelPickerShouldStopRefresh(error, taskCancelled: Task.isCancelled) {
        CrashReporting.capture(error, context: ["area": "model_picker.free_catalog", "mode": mode], withText: false)
      }
      return false
    }
    guard let hostCatalog = read, !Task.isCancelled, freeModelsHostKey == key else { return false }
    freeHostCatalogGroups = workModelCatalogGroups(
      hostCatalog: hostCatalog,
      currentModelId: currentModelId,
      currentProvider: currentProvider
    )
    rescopeCatalog()
    return true
  }

  @MainActor
  /// Groups whose models the host reads from the provider itself
  /// (`AgentChatModelCatalogRefreshProvider`).
  static let refreshableGroupKeys = [
    "codex", "opencode", "droid", "pi", "muse", "qwen", "kimi", "grok",
    "copilot", "devin", "antigravity", "lmstudio", "ollama",
  ]

  @MainActor
  @discardableResult
  private func refreshCatalog(for railKey: String) async -> Bool {
    let groupKey = railKey == workApiKeysGroupKey ? "opencode" : railKey
    guard cloudCatalog == nil, groupKey == "claude" || Self.refreshableGroupKeys.contains(groupKey) else { return true }
    // Claude has no provider-scoped refresh. Read the full host list after login.
    let refreshProvider = groupKey == "claude" ? nil : groupKey
    let scope = catalogMachineKey
    do {
      let hostCatalog = try await modelCatalog(mode: "refresh-stale", refreshProvider: refreshProvider)
      guard !Task.isCancelled, loadedCatalogMachineKey == scope else { return false }
      apply(hostCatalog: hostCatalog)
      if hostCatalog.stale == true {
        let freshCatalog = try await modelCatalog(mode: "force", refreshProvider: refreshProvider)
        guard !Task.isCancelled, loadedCatalogMachineKey == scope else { return false }
        apply(hostCatalog: freshCatalog)
      }
      return true
    } catch {
      if workModelPickerShouldStopRefresh(error, taskCancelled: Task.isCancelled) {
        return false
      }
      // Keep stale catalog visible.
      CrashReporting.capture(error, context: ["area": "model_picker.refresh", "provider": groupKey], withText: false)
      return true
    }
  }


  @MainActor
  private func apply(hostCatalog: AgentChatModelCatalog) {
    setHostGroups(workModelCatalogGroups(
      hostCatalog: hostCatalog,
      currentModelId: currentModelId,
      currentProvider: currentProvider
    ))
    pickInitialSelectionIfNeeded()
  }

  private func modelCatalog(
    mode: String,
    refreshProvider: String? = nil
  ) async throws -> AgentChatModelCatalog {
    if commandScope == .personal {
      return try await syncService.getPersonalChatModelCatalog(
        mode: mode,
        refreshProvider: refreshProvider,
        machineKey: personalMachineKey
      )
    }
    if catalogFromOtherLink {
      guard case .host(let host) = catalogMachine else {
        throw NSError(domain: "ADE", code: 14, userInfo: [NSLocalizedDescriptionKey: "That computer isn't connected. Connect it, then try again."])
      }
      guard let catalog = try await workReadModelCatalog(
        on: host,
        mode: mode,
        refreshProvider: refreshProvider
      ) else {
        throw NSError(domain: "ADE", code: 14, userInfo: [NSLocalizedDescriptionKey: "That computer's models could not be read. Try again."])
      }
      return catalog
    }
    return try await syncService.getChatModelCatalog(
      mode: mode,
      refreshProvider: refreshProvider,
      project: catalogProject,
      bypassCache: refreshProvider == nil && mode != "cached"
    )
  }

  private var claudeLoginHost: ProviderAccountsHost? {
    guard cloudCatalog == nil else { return nil }
    if case .host(let host) = catalogMachine { return host }
    return catalogFromOtherLink ? nil : syncService
  }

  @MainActor
  private func openPiLoginTerminal() async {
    guard !piLoginBusy else { return }
    piLoginBusy = true
    piLoginError = nil
    defer { piLoginBusy = false }

    do {
      if piLoginLane == nil {
        fallbackLoginLanes = try await syncService.fetchLanes(includeArchived: false)
      }
      guard let lane = piLoginLane else {
        piLoginError = "No active lane is available."
        return
      }
      // Pi owns its OAuth/device-code exchange. ADE only opens the native Pi
      // CLI and sends `/login` through the paired PTY; credentials stay in
      // the user's Pi profile on the desktop.
      let result = try await syncService.startPiLoginTerminal(laneId: lane.id)
      let sessionId = result.session?.id ?? result.sessionId
      syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(sessionId: sessionId)
      dismiss()
    } catch {
      piLoginError = error.localizedDescription
    }
  }

  /// An ADE Free Model the GitHub rule holds: its sheet opens (the lock,
  /// then the consent once unlocked) and nothing is picked.
  /// In a chat that reports to its parent, an ADE Free Model says why and
  /// opens no sheet.
  private func opensFreeModelsLock(_ model: WorkModelOption) -> Bool {
    // The computer's version arrived after the row was listed: the list drops the row, and nothing is picked.
    if !workComputerRunsAdeFreeModel(model.id, version: freeModelsHostVersion) {
      rescopeCatalog()
      return true
    }
    if adeFreeModelsBlockedInChat, workIsAdeFreeModel(model.id) {
      blockedFreeModelNotice = true
      return true
    }
    guard workIsAdeFreeModel(model.id), accountStore.account?.freeModels?.isLocked(model.id) == true else { return false }
    consentModel = model
    return true
  }

  private func tagInPrompt(model: WorkModelOption) {
    guard let onTagModel else { return }
    let effort = model.reasoningEfforts.first { $0.effort == selectedReasoningEffort }?.effort
      ?? model.defaultReasoningEffort
    onTagModel(model, effort, runtimeProvider(for: model))
    dismiss()
  }

  private func select(model: WorkModelOption, consentConfirmed: Bool = false) {
    if pickerMode == .tag, onTagModel != nil {
      tagInPrompt(model: model)
      return
    }
    guard canPick(model), model.isAvailable, model.isDirectConnectionModel || !opensFreeModelsLock(model) else { return }
    // An ADE Free Model shows sponsored cards in its chats: the one-time sheet
    // comes first, and the model is not picked until the person agrees.
    if !model.isDirectConnectionModel, workIsAdeFreeModel(model.id), !consentConfirmed, accountStore.account?.freeModels?.granted != true {
      consentModel = model
      return
    }

    selectedModelId = model.id
    selectedRuntimeProvider = runtimeProvider(for: model)

    if commandScope == .project, !model.isDirectConnectionModel { picker.pushRecent(model.id, syncService: syncService) }
    emitSelection(model)
  }

  private func select(reasoningEffort: String, for model: WorkModelOption) {
    if pickerMode == .tag, let onTagModel {
      let normalized = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      onTagModel(model, normalized.isEmpty ? nil : normalized, runtimeProvider(for: model))
      dismiss()
      return
    }
    guard canPick(model), model.isAvailable, !opensFreeModelsLock(model) else { return }
    if !workModelIdsEquivalent(model.id, selectedModelId) {
      selectedModelId = model.id
      selectedRuntimeProvider = runtimeProvider(for: model)
    }
    selectedReasoningEffort = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if commandScope == .project { picker.pushRecent(model.id, syncService: syncService) }
    emitSelection(model)
  }

  private func select(fastMode enabled: Bool, for model: WorkModelOption) {
    guard canPick(model), model.isAvailable, !opensFreeModelsLock(model) else { return }
    if !workModelIdsEquivalent(model.id, selectedModelId) {
      selectedModelId = model.id
      selectedRuntimeProvider = runtimeProvider(for: model)
    }
    selectedCodexFastMode = enabled
    if commandScope == .project { picker.pushRecent(model.id, syncService: syncService) }
    emitSelection(model)
  }

  private func select(copilotContextTier tier: String, for model: WorkModelOption) {
    guard canPick(model), model.isAvailable else { return }
    if !workModelIdsEquivalent(model.id, selectedModelId) {
      selectedModelId = model.id
      selectedRuntimeProvider = runtimeProvider(for: model)
    }
    selectedCopilotContextTier = workCopilotContextTier(tier)
    emitSelection(model)
  }

  private func select(copilotAutoTier tier: String, for model: WorkModelOption) {
    guard canPick(model), model.isAvailable else { return }
    if !workModelIdsEquivalent(model.id, selectedModelId) {
      selectedModelId = model.id
      selectedRuntimeProvider = runtimeProvider(for: model)
    }
    selectedCopilotAutoTier = tier
    emitSelection(model)
  }

  private func emitSelection(_ model: WorkModelOption, confirmedCloudKey: Bool = false) {
    if !confirmedCloudKey, payers.openChat != nil, payers.place?.isCloud == true,
       model.payer?.kind == .key, case .connection? = payers.change(to: model.payer, modelId: model.id) {
      pendingCloudKey = model
      return
    }
    if payers.listsPayers {
      // Before `onSelect`: the composer reads the payer with the model.
      payers.pick(model.payer, modelId: model.id, from: (currentProvider, currentModelId))
    }
    if model.payer?.kind == .api {
      let effort = model.reasoningEfforts.first { $0.effort == selectedReasoningEffort }?.effort
      onSelect(model, effort, runtimeProvider(for: model), false)
      return
    }
    let resolvedRuntimeProvider = runtimeProvider(for: model)
    let normalizedEffort = selectedReasoningEffort
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let effortPayload = normalizedEffort.isEmpty ? nil : normalizedEffort
    if resolvedRuntimeProvider == "grok", let staged = stagedGrokBilling, let onSelectGrokBilling {
      if let grokState = payers.grokBillingState() {
        switch grokState.resolveStaged(staged) {
        case .account(let conn), .key(let conn):
          stagedGrokBilling = nil
          onSelectGrokBilling(conn, model.id, effortPayload)
        case .staleKey:
          // Fail closed without clearing to account:grok: forward the stale
          // pinned connection so `applyGrokBillingPick` rejects it explicitly.
          onSelectGrokBilling(staged, model.id, effortPayload)
        case .none:
          stagedGrokBilling = nil
          onSelectGrokBilling(staged, model.id, effortPayload)
        }
      } else {
        onSelectGrokBilling(staged, model.id, effortPayload)
      }
      return
    }
    // The tiers go out first, so a parent that dismisses on `onSelect` already holds them.
    if providerFamilyKey(runtimeProvider(for: model)) == "copilot" {
      onSelectCopilotTiers?(selectedCopilotContextTier, selectedCopilotAutoTier)
    }
    onSelect(
      model,
      effortPayload,
      runtimeProvider(for: model),
      selectedCodexFastMode
    )
  }
}

// MARK: - Accounts and keys

/// What the picker asked the API keys page to open.
private struct WorkApiKeysRequest: Identifiable {
  var native: NativeApiKeyProvider?
  var console = false
  var forCloud = false
  var placeName: String? = nil
  var scopeKey: String? = nil
  var id: String { native?.rawValue ?? (console ? "opencode" : "keys") }
  var sheetPlace: AccountProviderApiKeySheet.Place {
    if forCloud { return .init(name: Brand.cloudName, scopeKey: IntegrationWhereScope.cloudKey, isCloud: true) }
    guard let scopeKey else { return .init() }
    return .init(name: placeName ?? "this computer", scopeKey: scopeKey, isCloud: false)
  }
}

/// Grok Build billing switcher for an open chat's model picker
/// (mirrors Desktop `ModelPickerContent.tsx` `grok-billing-switcher`).
private struct WorkGrokBillingBar: View {
  enum SelectedMode: Equatable {
    case account
    case key
    /// Staged key became stale/rejected/rotated: highlight neither option so
    /// the bar never misleads or silently falls back to Grok Build sign-in.
    case none
  }

  let selectedMode: SelectedMode
  let staleNotice: String?
  let keyStatus: WorkGrokKeyStatus
  let isCloud: Bool
  let isBusy: Bool
  let onSelectAccount: () -> Void
  let onSelectKey: (String) -> Void
  let onSettings: () -> Void

  private var availableKeyVersion: String? {
    if case .available(let version, _) = keyStatus { return version }
    return nil
  }

  private var keyTail: String? {
    if case .available(_, let tail) = keyStatus { return tail }
    return nil
  }

  private var notice: (text: String, settingsLabel: String?)? {
    if let staleNotice {
      let label: String? = switch keyStatus {
      case .rejected: "Check key"
      case .unversioned, .elsewhere, .failed, .unavailable: "Open settings"
      case .available, .checking: nil
      }
      return (staleNotice, label)
    }
    switch keyStatus {
    case .available:
      return selectedMode == .key
        ? (isCloud ? "Billed separately to your xAI API key." : "Billed to your xAI API key.", nil)
        : nil
    case .rejected:
      return ("xAI API key rejected. Test or replace it in Settings, or switch to Grok Build.", "Check key")
    case .checking:
      return ("Checking your xAI API key…", nil)
    case .unversioned:
      return ("Can’t confirm this xAI API key version. Save it again in Settings.", "Open settings")
    case .elsewhere:
      return ("This xAI API key isn’t available on this computer.", "Open settings")
    case .failed(let message):
      return (message, "Open settings")
    case .unavailable:
      return selectedMode == .key ? ("No xAI API key is available here. Switch to Grok Build or check Settings.", "Open settings") : nil
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text("Billing")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 4)
        HStack(spacing: 2) {
          Button(action: onSelectAccount) {
            Text("Grok Build")
              .font(.caption.weight(selectedMode == .account ? .semibold : .medium))
              .foregroundStyle(selectedMode == .account ? ADEColor.textPrimary : ADEColor.textSecondary)
              .lineLimit(1)
              .padding(.horizontal, 10)
              .frame(minHeight: 32)
              .background {
                if selectedMode == .account { ADEKitSegmentThumb() }
              }
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(isBusy)
          .accessibilityAddTraits(selectedMode == .account ? .isSelected : [])
          .accessibilityLabel("Grok Build sign-in billing")
          .accessibilityIdentifier("ModelPicker.GrokBilling.Account")

          Button {
            if let version = availableKeyVersion { onSelectKey(version) }
          } label: {
            HStack(spacing: 4) {
              Text("xAI API key")
              if case .rejected = keyStatus {
                Text("Rejected")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(ADEColor.warningText)
              } else if let keyTail {
                Text(keyTail)
                  .font(.caption2.monospaced())
                  .foregroundStyle(ADEColor.textSecondary)
              }
            }
            .font(.caption.weight(selectedMode == .key ? .semibold : .medium))
            .foregroundStyle(
              selectedMode == .key ? ADEColor.textPrimary
                : availableKeyVersion != nil ? ADEColor.textSecondary : ADEColor.textMuted
            )
            .lineLimit(1)
            .padding(.horizontal, 10)
            .frame(minHeight: 32)
            .background {
              if selectedMode == .key { ADEKitSegmentThumb() }
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(isBusy || availableKeyVersion == nil)
          .accessibilityAddTraits(selectedMode == .key ? .isSelected : [])
          .accessibilityLabel(keyTail.map { "xAI API key \($0)" } ?? "xAI API key")
          .accessibilityIdentifier("ModelPicker.GrokBilling.Key")
        }
        .adeKitSegmentTrack()
      }
      if let notice {
        HStack(spacing: 8) {
          Text(notice.text)
            .font(.caption)
            .foregroundStyle(staleNotice != nil ? ADEColor.warningText : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 4)
          if let label = notice.settingsLabel {
            Button(label, action: onSettings)
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accent)
              .buttonStyle(.plain)
          }
        }
        .accessibilityIdentifier("ModelPicker.GrokBilling.Notice")
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("ModelPicker.GrokBilling")
  }
}

/// Under the source tabs: which account or key the rows start on, who it
/// bills, and why it can't start a chat. Another row of its menu only changes
/// what the list shows.
private struct WorkPayerBar: View {
  let source: WorkPayerSource
  let shown: WorkPayerOption?
  let onShow: (WorkPayerOption) -> Void
  /// For a plan that needs a key in Cloud chat: uses a ready key, or opens the fix. Picks nothing.
  let onShowKey: (label: String, action: () -> Void)?
  var onRetryMachineMetadata: (() -> Void)? = nil
  let onSettings: () -> Void

  private var block: WorkPayerBlock? { shown?.block ?? (shown == nil ? source.block : nil) }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let shown, source.options.count > 1 || shown.kind != .account || shown.label != source.label {
        HStack(spacing: 8) {
          let canSwitch = source.options.count > 1
            || (!source.options.isEmpty && !source.options.contains { $0.selection == shown.selection })
          if canSwitch { menu(shown) } else { name(shown) }
          Spacer(minLength: 4)
          if shown.kind != .account, shown.block == nil {
            Text(shown.api?.openCodeConsole == true ? "Access unverified" : "Billed to this key")
              .font(.caption2.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
      } else if shown == nil, source.options.contains(where: { $0.api?.openCodeConsole == true }) {
        menu(nil)
      }
      if let block {
        VStack(alignment: .leading, spacing: 4) {
          Text(block.reason)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          if block.kind == .mode || block.kind == .cliOnly, let onShowKey {
            action(onShowKey.label, onShowKey.action)
          } else if block.retriesMachineMetadata, let onRetryMachineMetadata {
            action(block.actionLabel ?? "Try again", onRetryMachineMetadata)
          } else if let label = block.actionLabel {
            action(label, onSettings)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("ModelPicker.PayerNotice")
      }
    }
  }

  private func menu(_ shown: WorkPayerOption?) -> some View {
    ADEMenu {
      ForEach(source.options) { option in
        Button {
          onShow(option)
        } label: {
          Label {
            Text(option.label)
            if let line = option.block?.note ?? option.detail { Text(line) }
          } icon: {
            if option.selection == shown?.selection { Image(systemName: "checkmark") }
          }
        }
      }
    } label: {
      HStack(spacing: 5) {
        if let shown { name(shown) } else { Text("Choose key") }
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      .frame(minHeight: 32)
      .contentShape(Rectangle())
    }
    .accessibilityLabel(shown.map { "\($0.kind == .account ? "Account" : "Key"): \($0.label)" } ?? "Choose key")
    .accessibilityHint("Changes the list. A model starts on it only when you pick one.")
    .accessibilityIdentifier("ModelPicker.Payer")
  }

  private func name(_ option: WorkPayerOption) -> some View {
    HStack(spacing: 6) {
      Image(systemName: option.kind == .account ? "person.crop.circle" : "key")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityHidden(true)
      Text(option.label)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.middle)
      if let detail = option.detail {
        Text(detail)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
    }
  }

  private func action(_ title: String, _ run: @escaping () -> Void) -> some View {
    Button(title, action: run)
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.accentText)
      .buttonStyle(.plain)
      .frame(minHeight: 32)
  }
}

// MARK: - Rail

enum ModelPickerRailSelection: Equatable {
  case favorites
  case recents
  /// Every free model on the chat's machine (`WorkFreeModels.swift`).
  case free
  case providerGroup(key: String, label: String)
  /// The machine's saved Custom harnesses (`account.getMachineInventory`).
  /// Only offered when the surface can launch one.
  case custom

  static func == (lhs: ModelPickerRailSelection, rhs: ModelPickerRailSelection) -> Bool {
    switch (lhs, rhs) {
    case (.favorites, .favorites): return true
    case (.recents, .recents): return true
    case (.free, .free): return true
    case (.custom, .custom): return true
    case (.providerGroup(let lk, _), .providerGroup(let rk, _)): return lk == rk
    default: return false
    }
  }
}

enum ModelPickerRailEntry: Identifiable, Equatable {
  case favorites
  case recents
  case free
  case providerGroup(key: String, label: String)
  case custom

  var id: String {
    switch self {
    case .favorites: return "_favorites"
    case .recents: return "_recents"
    case .free: return "_free"
    case .providerGroup(let key, _): return "provider:\(key)"
    case .custom: return "_custom"
    }
  }

  var selection: ModelPickerRailSelection {
    switch self {
    case .favorites: return .favorites
    case .recents: return .recents
    case .free: return .free
    case .providerGroup(let key, let label): return .providerGroup(key: key, label: label)
    case .custom: return .custom
    }
  }

  var isProviderGroup: Bool {
    if case .providerGroup = self { return true }
    return false
  }
}

/// The Free models page's mark: a promo seal reading FREE, drawn like the icons
/// around it, outlined and filled when selected (the desktop's `FreeSeal`).
/// The button's own label already says it.
private struct ModelPickerFreeSeal: View {
  let filled: Bool

  private var tint: Color { filled ? ADEColor.successText : ADEColor.textSecondary }

  var body: some View {
    Text("FREE")
      .font(.system(size: 8, weight: .bold))
      .foregroundStyle(filled ? ADEKit.surface : tint)
      .fixedSize()
      .frame(width: 30, height: 30)
      .background {
        if filled { ModelPickerSealShape().fill(tint) }
        ModelPickerSealShape().stroke(tint, style: StrokeStyle(lineWidth: 1.3, lineJoin: .round))
      }
      .accessibilityHidden(true)
  }
}

/// A round seal with twelve points.
private struct ModelPickerSealShape: Shape {
  func path(in rect: CGRect) -> Path {
    let points = 12
    let outer = min(rect.width, rect.height) / 2
    let inner = outer * 0.84
    var path = Path()
    for step in 0..<(points * 2) {
      let radius = step.isMultiple(of: 2) ? outer : inner
      let angle = Double.pi * Double(step) / Double(points) - Double.pi / 2
      let point = CGPoint(x: rect.midX + radius * CGFloat(cos(angle)), y: rect.midY + radius * CGFloat(sin(angle)))
      if step == 0 { path.move(to: point) } else { path.addLine(to: point) }
    }
    path.closeSubpath()
    return path
  }
}

struct ModelPickerRail: View {
  let entries: [ModelPickerRailEntry]
  let selected: ModelPickerRailSelection
  let favoritesCount: Int
  let recentsCount: Int
  let onSelect: (ModelPickerRailSelection) -> Void

  var body: some View {
    ScrollView(.vertical, showsIndicators: false) {
      VStack(alignment: .center, spacing: 4) {
        ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
          if index > 0, entry.isProviderGroup, !entries[index - 1].isProviderGroup {
            Divider()
              .overlay(ADEColor.glassBorder.opacity(0.8))
              .frame(width: 28)
              .padding(.vertical, 2)
          }
          railButton(entry)
        }
      }
      .padding(.vertical, 8)
      .padding(.horizontal, 5)
    }
    .frame(width: 60)
  }

  @ViewBuilder
  private func railButton(_ entry: ModelPickerRailEntry) -> some View {
    let isActive = entry.selection == selected
    Button {
      onSelect(entry.selection)
    } label: {
      ZStack(alignment: .topTrailing) {
        railIcon(for: entry, isActive: isActive)
          .frame(maxWidth: .infinity, minHeight: 44)
          .background {
            if isActive {
              RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(ADEKit.surface)
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
            }
          }
        if let badge = badgeCount(for: entry), badge > 0 {
          Text("\(badge)")
            .font(.adeMono(9, weight: .medium))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.top, 3)
            .padding(.trailing, 4)
        }
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel(for: entry))
    .accessibilityAddTraits(isActive ? .isSelected : [])
  }

  private func badgeCount(for entry: ModelPickerRailEntry) -> Int? {
    switch entry {
    case .favorites: return favoritesCount
    case .recents: return recentsCount
    case .free, .providerGroup, .custom: return nil
    }
  }

  @ViewBuilder
  private func railIcon(for entry: ModelPickerRailEntry, isActive: Bool) -> some View {
    switch entry {
    case .favorites:
      Image(systemName: isActive ? "star.fill" : "star")
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(isActive ? ADEColor.warningText : ADEColor.textSecondary)
    case .recents:
      Image(systemName: isActive ? "clock.fill" : "clock")
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(isActive ? ADEColor.textPrimary : ADEColor.textSecondary)
    case .free:
      ModelPickerFreeSeal(filled: isActive)
    case .providerGroup(let key, _):
      WorkProviderBareLogo(
        provider: workRailLogoProvider(for: key),
        fallbackSymbol: providerIcon(key),
        tint: providerTint(key),
        size: 18
      )
    case .custom:
      WorkCustomToolMark(size: 18)
        .frame(width: 18, height: 18)
        .opacity(isActive ? 1 : 0.85)
    }
  }

  private func accessibilityLabel(for entry: ModelPickerRailEntry) -> String {
    switch entry {
    case .favorites: return "Favorites (\(favoritesCount))"
    case .recents: return "Recents (\(recentsCount))"
    case .free: return "Free models"
    case .providerGroup(_, let label): return label
    case .custom: return "Custom"
    }
  }
}

// MARK: - Content pane

struct ModelPickerContentPane: View {
  let selection: ModelPickerRailSelection
  let isSearching: Bool
  let searchText: String
  let models: [WorkModelOption]
  let providerTabs: [WorkModelProvider]
  let selectedProviderTabKey: String?
  let selectedModelId: String
  let selectedReasoningEffort: String
  let selectedCodexFastMode: Bool
  let fastModeAllowed: Bool
  let favorites: [String]
  let isBusy: Bool
  let onSelect: (WorkModelOption) -> Void
  let onSelectReasoning: (WorkModelOption, String) -> Void
  let onToggleFastMode: (WorkModelOption, Bool) -> Void
  let selectedCopilotContextTier: String
  let selectedCopilotAutoTier: String?
  let copilotAutoTierPending: Bool
  let onToggleCopilotContext: (WorkModelOption, String) -> Void
  let onSelectCopilotAutoTier: (WorkModelOption, String) -> Void
  let onSelectProviderTab: (String) -> Void
  let onToggleFavorite: (String) -> Void
  let onClaudeLogin: ((String) -> Void)?
  let isClaudeLoginBusy: Bool
  let claudeLoginError: String?
  let onPiLogin: (() -> Void)?
  let isPiLoginBusy: Bool
  let piLoginError: String?
  var onSwitchToChat: (() -> Void)?
  /// The Free page's setup, shown while it lists nothing.
  var freeSetupPhase: WorkFreeModelsSetup.Phase = .idle
  var freeCatalogRefreshing = false
  var onGetFreeModels: () -> Void = {}
  var onRefreshFreeModels: () -> Void = {}
  /// A locked ADE Free Model's short line (`CloudFreeModelsLock.rowLine`); nil for every other row.
  var freeModelsLockLine: (WorkModelOption) -> String? = { _ in nil }
  /// Locked rows look unavailable (a chat that reports to its parent), not only locked.
  var freeModelsLockDimmed = false
  var freeModels: CloudFreeModelsState?
  var plusModels: [WorkAdeFreeModel] = []
  var onShowPlans: () -> Void = {}
  let syncService: SyncService
  /// The rows are DAEX Free Models, in that order.
  var cheapestFirst = false
  var cloudChat = false
  var runtimeProvider: (WorkModelOption) -> String = { $0.provider }
  /// Source tabs that can't start a chat now. They still open, and say why.
  var dimmedTabs: Set<String> = []
  /// The account or key of the source tab (`WorkPayerBar`).
  var payerBar: AnyView? = nil
  var consoleEmpty: AnyView? = nil
  var isCurrent: ((WorkModelOption) -> Bool)? = nil
  var allowTaggingUnavailable = false
  var tagAvailabilityBadge: ((WorkModelOption) -> String?)? = nil
  var onTagInPrompt: ((WorkModelOption) -> Void)? = nil

  private var catalogGroupKey: String? {
    if case .providerGroup(let key, _) = selection { return key }
    return nil
  }

  private var rowStyle: ModelPickerRowStyle {
    if isSearching { return .compact }
    switch selection {
    case .favorites, .recents:
      return .compact
    case .providerGroup, .free:
      return .detailed
    case .custom:
      return .compact
    }
  }

  private var terminalLoginBannerProvider: String? {
    // A key or another payer's page needs no sign-in.
    guard onClaudeLogin != nil,
          models.first?.payer.map({ $0.kind == .account && ($0.stop == nil || $0.block?.kind == .missing) }) ?? true else { return nil }
    if case .providerGroup(let key, _) = selection {
      let family = providerFamilyKey(key)
      guard family == "claude" || family == "codex" else { return nil }
      return models.contains { !$0.isAvailable } ? family : nil
    }
    if models.contains(where: { !$0.isAvailable && providerFamilyKey(runtimeProvider($0)) == "claude" }) { return "claude" }
    if models.contains(where: { !$0.isAvailable && providerFamilyKey(runtimeProvider($0)) == "codex" }) { return "codex" }
    return nil
  }

  private var showsClaudeLoginAction: Bool {
    terminalLoginBannerProvider != nil
  }

  private var showsPiLoginAction: Bool {
    guard onPiLogin != nil else { return false }
    if case .providerGroup(let key, _) = selection, key == "pi" {
      return models.contains { !$0.isAvailable }
    }
    return models.contains {
      !$0.isAvailable && (providerFamilyKey($0.provider) == "pi" || $0.id.lowercased().hasPrefix("pi/"))
    }
  }

  private var showsHeader: Bool {
    if isSearching { return true }
    if case .providerGroup = selection, providerTabs.count > 1 {
      return false
    }
    return true
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if showsHeader {
        header
      }
      providerTabStrip
      payerBar
      if showsClaudeLoginAction {
        claudeLoginBanner
      }
      if showsPiLoginAction {
        piLoginBanner
      }
      Divider().overlay(ADEKit.rule)
      if models.isEmpty && onSwitchToChat == nil {
        emptyState
      } else {
        modelList
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }

  private var modelList: some View {
    let favoriteIds = Set(favorites)
    return ScrollView {
      if let onSwitchToChat {
        VStack(alignment: .leading, spacing: 12) {
          HStack(alignment: .top, spacing: 10) {
            Image(systemName: "bubble.left.and.bubble.right.fill")
              .font(.system(size: 16, weight: .medium))
              .foregroundStyle(ADEColor.accent)
              .frame(width: 34, height: 34)
              .background(ADEColor.accent.opacity(0.1), in: Circle())
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
              Text("\(Brand.name) Free Models")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
              Text("Available in Chats only, not CLI")
                .minimumScaleFactor(0.9)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
            }
            .lineLimit(1)
          }
          if let usage = freeModels?.usage {
            WorkFreeModelsDayBar(
              usage: usage, syncService: syncService,
              hasNoBarModels: freeModels?.noBarModelIds?.isEmpty == false
            )
          }
          Button("Switch to Chat", action: onSwitchToChat)
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, adaptive: true))
            .disabled(isBusy)
        }
        .adeKitCard(padding: 14)
        .padding(.horizontal, 12)
        .padding(.top, 12)
      }
      if cheapestFirst, let usage = freeModels?.usage {
        WorkFreeModelsDayBar(usage: usage, syncService: syncService, hasNoBarModels: models.contains {
          workDaexFreeModelSkipsBar($0.id, free: freeModels)
        })
        .adeKitCard(padding: 12)
        .padding(.horizontal, 12)
        .padding(.top, 12)
      }
      // Keep each row a direct lazy child, even for a full-catalog search.
      ADEDividedLazyRows(items: models, id: \.rowId) { model in
        ModelPickerListRow(
          model: model,
          style: rowStyle,
          catalogGroupKey: catalogGroupKey,
          rowRuntimeProvider: runtimeProvider(model),
          isSelected: isCurrent?(model) ?? workModelIdsEquivalent(model.id, selectedModelId),
          isFavorite: favoriteIds.contains(model.id),
          isBusy: isBusy,
          selectedReasoningEffort: selectedReasoningEffort,
          selectedCodexFastMode: selectedCodexFastMode,
          fastModeAllowed: fastModeAllowed,
          onSelect: { onSelect(model) },
          onSelectReasoning: { effort in onSelectReasoning(model, effort) },
          onToggleFastMode: { enabled in onToggleFastMode(model, enabled) },
          selectedCopilotContextTier: selectedCopilotContextTier,
          selectedCopilotAutoTier: selectedCopilotAutoTier,
          copilotAutoTierPending: copilotAutoTierPending,
          onToggleCopilotContext: { tier in onToggleCopilotContext(model, tier) },
          onSelectCopilotAutoTier: { tier in onSelectCopilotAutoTier(model, tier) },
          onToggleFavorite: { onToggleFavorite(model.id) },
          onClaudeLogin: onClaudeLogin,
          isClaudeLoginBusy: isClaudeLoginBusy,
          onPiLogin: onPiLogin,
          isPiLoginBusy: isPiLoginBusy,
          lockLine: freeModelsLockLine(model),
          lockDimmed: freeModelsLockDimmed,
          skipsBar: workDaexFreeModelSkipsBar(model.id, free: freeModels),
          barEmpty: freeModels?.usage?.at(Date()).leftPercent == 0,
          suppressAdSupportedBadge: cheapestFirst,
          allowTaggingUnavailable: allowTaggingUnavailable,
          onTagInPrompt: onTagInPrompt.map { handler in { handler(model) } },
          cloudRouteBadge: {
            if let tagBadge = tagAvailabilityBadge?(model) {
              return tagBadge
            }
            if let payer = model.payer {
              // Say it here only where no bar above the list does.
              if let label = model.payerLabel { return [label, payer.block?.note].compactMap { $0 }.joined(separator: " · ") }
              return payer.block?.kind == .mode ? payer.block?.note : nil
            }
            guard cloudChat else { return nil }
            let runtime = providerFamilyKey(runtimeProvider(model))
            let store = AccountCloudLaunchStore.shared
            let route = WorkCloudChatRoute.resolve(
              onCloud: true, provider: runtime, credentialId: model.credentialId,
              keyState: store.hasCurrentAccountSignIns ? store.accountSignIns?.launchKeyState(runtime) ?? .unknown : .unknown
            )
            // A row the person picked to run on its API key says so: that is billed separately.
            if route == .ready, model.credentialId == "default" { return "API key" }
            return route.badge
          }()
        )
      }
      .adeKitCard(padding: nil)
      .padding(12)
      if !plusModels.isEmpty {
        HStack(alignment: .center, spacing: 8) {
          ADEEyebrow("Included with Plus")
          Spacer(minLength: 4)
          ADEKitTag(text: "2× daily limit", tone: .accent, keepsCase: true)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        ADEDividedLazyRows(items: plusModels, id: \.id) { model in
          Button {
            ADEHaptics.light()
            onShowPlans()
          } label: {
            HStack(spacing: 9) {
              let logo = model.maker.logoKey
              WorkProviderBareLogo(provider: logo, fallbackSymbol: providerIcon(logo), tint: providerTint(logo), size: 20)
              VStack(alignment: .leading, spacing: 3) {
                Text(model.displayName)
                  .font(.system(size: 14.5, weight: .medium))
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(1)
                HStack(spacing: 6) {
                  Text(model.maker.label)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(ADEColor.textSecondary)
                  WorkFreeModelUsage(cost: model.cost, unlimited: workDaexFreeModelSkipsBar(model.id, free: freeModels))
                }
              }
              Spacer(minLength: 4)
              ADEKitTag(text: "Plus", tone: .accent, keepsCase: true)
              ADESettingsChevron()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .accessibilityHint("View \(Brand.cloudName) plans")
        }
        .adeKitCard(padding: nil)
        .padding(.horizontal, 12)
        .padding(.bottom, 16)
      }
    }
    .scrollIndicators(.hidden)
    .id(isSearching)
  }

  @ViewBuilder
  private var providerTabStrip: some View {
    if providerTabs.count > 1 {
      ScrollView(.horizontal, showsIndicators: true) {
        let activeKey = activeProviderTabKey
        HStack(spacing: 2) {
          ForEach(providerTabs) { provider in
            let selected = provider.key == activeKey
            Button {
              onSelectProviderTab(provider.key)
            } label: {
              Text(provider.displayName)
                .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
                .opacity(dimmedTabs.contains(provider.key) ? 0.5 : 1)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(minHeight: 32)
                .background {
                  if selected {
                    ADEKitSegmentThumb()
                  }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityHint(dimmedTabs.contains(provider.key) ? "Can’t start a chat now. Opens the reason." : "")
          }
        }
        .adeKitSegmentTrack()
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
      }
      .scrollIndicators(.visible, axes: .horizontal)
      .padding(.top, showsHeader ? 0 : 10)
    }
  }

  private var activeProviderTabKey: String? {
    selectedProviderTabKey
      ?? providerTabs.first(where: { tab in
        tab.models.contains { workModelIdsEquivalent($0.id, selectedModelId) }
      })?.key
      ?? providerTabs.first(where: { tab in
        tab.models.contains(where: { $0.isAvailable })
      })?.key
      ?? providerTabs.first?.key
  }

  @ViewBuilder
  private var claudeLoginBanner: some View {
    let loginProvider = terminalLoginBannerProvider ?? "claude"
    let loginLabel = loginProvider == "codex" ? "Codex" : "Claude"
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 10) {
        WorkProviderBareLogo(
          provider: loginProvider,
          fallbackSymbol: providerIcon(loginProvider),
          tint: providerTint(loginProvider),
          size: 18
        )
        VStack(alignment: .leading, spacing: 2) {
          Text("\(loginLabel) is signed out")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("Finish sign-in in a terminal.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        Button {
          onClaudeLogin?(loginProvider)
        } label: {
          HStack(spacing: 6) {
            if isClaudeLoginBusy {
              ProgressView()
                .controlSize(.small)
                .tint(ADEColor.textPrimary)
            } else {
              Image(systemName: "arrow.right.circle.fill")
                .font(.caption.weight(.bold))
            }
            Text("Login to \(loginLabel)")
              .font(.caption.weight(.bold))
              .lineLimit(1)
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(isClaudeLoginBusy)
        .accessibilityLabel("Login to \(loginLabel)")
      }
      if let claudeLoginError, !claudeLoginError.isEmpty {
        Text(claudeLoginError)
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .adeKitCard(padding: 12)
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
  }

  @ViewBuilder
  private var piLoginBanner: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 10) {
        WorkProviderBareLogo(
          provider: "pi",
          fallbackSymbol: providerIcon("pi"),
          tint: providerTint("pi"),
          size: 18
        )
        VStack(alignment: .leading, spacing: 2) {
          Text("Pi is signed out")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("Finish sign-in on the machine.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        Button {
          onPiLogin?()
        } label: {
          HStack(spacing: 6) {
            if isPiLoginBusy {
              ProgressView()
                .controlSize(.small)
                .tint(ADEColor.textPrimary)
            } else {
              Image(systemName: "arrow.right.circle.fill")
                .font(.caption.weight(.bold))
            }
            Text("Open Pi /login")
              .font(.caption.weight(.bold))
              .lineLimit(1)
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(isPiLoginBusy)
        .accessibilityLabel("Open Pi native login")
      }
      if let piLoginError, !piLoginError.isEmpty {
        Text(piLoginError)
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .adeKitCard(padding: 12)
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
  }

  @ViewBuilder
  private var header: some View {
    HStack(spacing: 8) {
      headerLeadingIcon
        .frame(width: 20)
      Text(headerTitle)
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .accessibilityAddTraits(.isHeader)
      Spacer(minLength: 4)
      if !models.isEmpty {
        Text("\(models.count)")
          .font(.adeMono(12, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 8)
          .frame(minHeight: 22)
          .background(ADEKit.track, in: Capsule())
          .fixedSize()
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
  }

  @ViewBuilder
  private var headerLeadingIcon: some View {
    if isSearching {
      Image(systemName: "magnifyingglass")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
    } else {
      switch selection {
      case .favorites:
        Image(systemName: "star.fill")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.warningText)
      case .recents:
        Image(systemName: "clock.fill")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
      case .free:
        Image(systemName: "gift.fill")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.successText)
      case .providerGroup(let key, _):
        WorkProviderBareLogo(
          provider: workRailLogoProvider(for: key),
          fallbackSymbol: providerIcon(key),
          tint: providerTint(key),
          size: 16
        )
      case .custom:
        Image(systemName: "slider.horizontal.3")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
  }

  private var headerTitle: String {
    if isSearching {
      let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
      return "Search · \"\(trimmed)\""
    }
    switch selection {
    case .favorites: return "Favorites"
    case .recents: return "Recents"
    case .free: return "Free"
    case .providerGroup(_, let label): return label
    case .custom: return "Custom"
    }
  }

  @ViewBuilder
  private var emptyState: some View {
    if let consoleEmpty {
      consoleEmpty
    } else if selection == .free && !isSearching {
      WorkFreeModelsSetupPane(
        phase: freeSetupPhase,
        isRefreshingCatalog: freeCatalogRefreshing,
        onGet: onGetFreeModels,
        onRefresh: onRefreshFreeModels
      )
    } else {
      plainEmptyState
    }
  }

  @ViewBuilder
  private var plainEmptyState: some View {
    ScrollView {
      ADEEmptyStateView(symbol: emptyImage, title: emptyTitle, message: emptyHint)
        .padding(12)
    }
    .defaultScrollAnchor(.center, for: .alignment)
    .scrollBounceBehavior(.basedOnSize)
  }

  private var emptyImage: String {
    if isSearching { return "magnifyingglass" }
    switch selection {
    case .favorites: return "star"
    case .recents: return "clock"
    case .free: return "gift"
    case .providerGroup(let key, _): return providerFamilyKey(key) == "pi" ? "terminal.fill" : "cpu"
    case .custom: return "slider.horizontal.3"
    }
  }

  private var emptyTitle: String {
    if isSearching { return "No models match this search." }
    switch selection {
    case .favorites: return favorites.isEmpty ? "No favorites yet." : "No favorites on this computer."
    case .recents: return "No recent models."
    case .free: return "No free models."
    case .providerGroup(let key, _):
      return providerFamilyKey(key) == "pi" ? "No Pi models are available." : "No models in this provider."
    case .custom: return "No custom harnesses."
    }
  }

  private var emptyHint: String {
    if isSearching {
      return "Try a different name, family, or model ID."
    }
    switch selection {
    case .favorites where !favorites.isEmpty:
      return "The models you starred are not available here. Pick another model from the list on the left."
    case .favorites:
      return "Tap the star on any model to pin it here. Favorites sync across your \(Brand.name) account."
    case .recents:
      return "Models you pick here will appear in the recents list, on every paired surface."
    case .free:
      return "Free models need no account or key."
    case .providerGroup(let key, _):
      if providerFamilyKey(key) == "pi" {
        return "Use Pi’s native /login or configure a local Pi provider on the paired machine, then refresh."
      }
      return "Sign in to this provider on the paired machine to load its models."
    case .custom:
      return "Create a custom harness on the paired machine in Settings → Custom providers."
    }
  }
}

// MARK: - Row

/// The Free tag uses the text contrast token. Sponsored models keep the
/// shared long and short labels, including the full VoiceOver description.
@MainActor @ViewBuilder
private func modelPickerName<Name: View>(
  badge: WorkFreeModelBadge?, @ViewBuilder name: () -> Name
) -> some View {
  if let badge, badge == .adSupported {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        name()
        WorkFreeModelBadgeTag(badge: badge)
      }
      HStack(spacing: 6) {
        name()
        WorkFreeModelBadgeTag(badge: badge, short: true)
      }
    }
  } else {
    HStack(spacing: 6) {
      name()
      if let badge {
        ADEKitTag(text: badge.label, color: ADEColor.successText, keepsCase: true)
          .accessibilityLabel(badge.label)
      }
    }
  }
}

enum ModelPickerRowStyle {
  case compact
  case detailed
}

// Deliberately NOT `Equatable` / `.equatable()`. Rows render inside a `LazyVStack`,
// so only the handful of visible rows ever diff and skipping that work saves close
// to nothing. It is not free, either: when `EquatableView`'s `==` returns true
// SwiftUI keeps the installed view value, including its captured closures, and those
// close over this view's `let`s (`currentModelId`, `lanes`, `onSelect`) and, through
// `onSelect`, over the presenting view's state. A sync update arriving while the
// sheet is open would then be invisible to a tapped row.
struct ModelPickerListRow: View {
  let model: WorkModelOption
  let style: ModelPickerRowStyle
  let catalogGroupKey: String?
  var rowRuntimeProvider: String? = nil
  let isSelected: Bool
  let isFavorite: Bool
  let isBusy: Bool
  let selectedReasoningEffort: String
  let selectedCodexFastMode: Bool
  var fastModeAllowed: Bool = true
  let onSelect: () -> Void
  let onSelectReasoning: (String) -> Void
  let onToggleFastMode: (Bool) -> Void
  var selectedCopilotContextTier: String = "default"
  var selectedCopilotAutoTier: String? = nil
  var copilotAutoTierPending: Bool = false
  var onToggleCopilotContext: (String) -> Void = { _ in }
  var onSelectCopilotAutoTier: (String) -> Void = { _ in }
  let onToggleFavorite: () -> Void
  let onClaudeLogin: ((String) -> Void)?
  let isClaudeLoginBusy: Bool
  let onPiLogin: (() -> Void)?
  let isPiLoginBusy: Bool
  /// A locked ADE Free Model: a small lock and this line under its name.
  /// Still tappable: the tap opens the lock sheet, never picks it.
  var lockLine: String? = nil
  /// The locked row is not offered in this chat: greyed and read as
  /// unavailable, and still tappable so the tap can say why.
  var lockDimmed = false
  var skipsBar = false
  var barEmpty = false
  /// True on the dedicated DAEX Free Models tab where the whole list is ad-supported,
  /// preventing repetitive per-row `Ads` / `Ad-supported` pills from truncating model names.
  var suppressAdSupportedBadge = false
  var allowTaggingUnavailable = false
  var onTagInPrompt: (() -> Void)? = nil
  var cloudRouteBadge: String? = nil

  private var meteredOut: Bool { barEmpty && adeFree != nil && !skipsBar && lockLine == nil }
  @State private var rememberedLinearEffort: String? = nil

  /// Drawn and read as available: neither unavailable nor a dimmed lock.
  private var looksAvailable: Bool {
    model.isAvailable && model.payer?.stop == nil && !meteredOut && !(lockDimmed && lockLine != nil)
  }

  private var isHighlighted: Bool {
    isSelected
  }

  private var rowLogoProvider: String {
    workModelRowLogoProvider(for: model, catalogGroupKey: catalogGroupKey)
  }

  private var supportedTiers: [String] {
    var seen = Set<String>()
    return model.reasoningEfforts.compactMap { effort in
      let tier = effort.effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard !tier.isEmpty, seen.insert(tier).inserted else { return nil }
      return tier
    }
  }

  private var linearSupportedTiers: [String] {
    supportedTiers.filter { $0 != "persistent" }
  }

  private var supportsPersistentMode: Bool {
    supportedTiers.contains("persistent")
  }

  private var isPersistentActive: Bool {
    supportsPersistentMode
      && selectedReasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "persistent"
  }

  private var rowTerminalLoginProvider: String? {
    let family = providerFamilyKey(rowRuntimeProvider ?? model.provider)
    guard model.payer.map({ $0.kind == .account && ($0.stop == nil || $0.block?.kind == .missing) }) ?? true else { return nil }
    return !model.isAvailable && (family == "claude" || family == "codex") && onClaudeLogin != nil ? family : nil
  }

  private var showsClaudeLoginAction: Bool {
    rowTerminalLoginProvider != nil
  }

  private var showsPiLoginAction: Bool {
    !model.isAvailable
      && (providerFamilyKey(model.provider) == "pi" || model.id.lowercased().hasPrefix("pi/"))
      && onPiLogin != nil
  }

  private var adeFree: WorkAdeFreeModel? { workAdeFreeModel(modelId: model.factsId) }

  /// The caption under the name: a DAEX Free Model's maker and cost, a Pi
  /// model's context, Copilot's facts, or what an API model's nickname stands for.
  private var modelCaption: String? {
    adeFree?.maker.label ?? workPiModelContextLabel(for: model) ?? model.copilotFacts ?? model.apiConnectionCaption
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        onSelect()
      } label: {
        headerRow
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      // A blocked account or key says why when pressed. In Tag mode, even
      // cross-machine or unsigned-in models stay tappable to insert a ref chip.
      .disabled(isBusy || (!allowTaggingUnavailable && ((!model.isAvailable && model.payer?.stop == nil) || meteredOut)))
      .opacity(!allowTaggingUnavailable && meteredOut ? 0.55 : 1)
      .contextMenu {
        if let onTagInPrompt {
          Button {
            onTagInPrompt()
          } label: {
            Label("Tag in prompt", systemImage: "at")
          }
        }
      }

      if isHighlighted && shouldShowSelectedControls && !meteredOut {
        VStack(alignment: .leading, spacing: 8) {
          if isCopilotAutoRow {
            copilotAutoProfilePills
          } else if !supportedTiers.isEmpty {
            if !linearSupportedTiers.isEmpty {
              reasoningPills(tiers: linearSupportedTiers)
                .opacity(isPersistentActive ? 0.5 : 1)
            }
            if selectedReasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "ultra" {
              ultraReasoningWarning
            }
            if supportsPersistentMode {
              persistentModeToggle
            }
          }
          if supportsCopilotContextToggle {
            copilotContextToggle
          }
          if model.supportsCodexFastMode {
            fastModeToggle
          }
        }
        .padding(.top, style == .detailed ? 8 : 6)
      }

      if showsClaudeLoginAction {
        claudeLoginButton
          .padding(.top, style == .detailed ? 7 : 5)
      }
      if showsPiLoginAction {
        piLoginButton
          .padding(.top, style == .detailed ? 7 : 5)
      }
    }
    .padding(.leading, style == .compact ? 6 : 12)
    .padding(.trailing, style == .compact ? 12 : 6)
    .padding(.vertical, 8)
    // A row in the group's panel; the accent tints only the selected one.
    .background(isHighlighted ? ADEColor.accent.opacity(0.08) : Color.clear)
    .contentShape(Rectangle())
  }

  private var shouldShowSelectedControls: Bool {
    !supportedTiers.isEmpty || model.supportsCodexFastMode || isCopilotAutoRow || supportsCopilotContextToggle
  }

  private var isCopilotAutoRow: Bool {
    workCopilotIsAutoModel(modelId: model.factsId, provider: model.provider)
  }

  /// A Copilot model whose catalog lists the long tier gets the context toggle.
  private var supportsCopilotContextToggle: Bool {
    providerFamilyKey(model.provider) == "copilot" && model.contextTiers.contains("long_context")
  }

  @ViewBuilder
  private var headerRow: some View {
    let compact = style == .compact
    let logo = rowLogoProvider
    let rawBadge = workFreeModelEntry(modelId: model.factsId)?.badge
    let badge = suppressAdSupportedBadge && rawBadge == .adSupported ? nil : rawBadge
    let newer = workModelNewerVersionName(model.factsId)
    let caption = modelCaption
    HStack(spacing: compact ? 8 : 9) {
      if compact { favoriteButton }
      WorkProviderBareLogo(
        provider: logo,
        fallbackSymbol: providerIcon(logo),
        tint: providerTint(logo),
        size: compact ? 18 : 20
      )
      VStack(alignment: .leading, spacing: 3) {
        modelPickerName(badge: badge) {
          Text(model.displayName)
            .font(.system(size: 14.5, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(looksAvailable ? ADEColor.textPrimary : ADEColor.textMuted)
            .lineLimit(1)
          if newer != nil { previousVersionTag }
          if adeFree?.isNew == true {
            ADEKitTag(text: "New", tone: .neutral, keepsCase: true)
              .layoutPriority(1)
              .accessibilityHidden(true)
          }
        }
        if let cloudRouteBadge {
          Text(cloudRouteBadge)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(ADEColor.textMuted.opacity(0.10), in: Capsule())
        }
        if let caption {
          HStack(spacing: 6) {
            Text(caption)
              .font(.caption2.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
            if let adeFree {
              WorkFreeModelUsage(cost: adeFree.cost, unlimited: skipsBar)
            }
          }
        }
        if let lockLine { lockLineView(lockLine) }
      }
      Spacer(minLength: compact ? 4 : 6)
      if !compact { favoriteButton }
    }
    .accessibilityLabel(modelAccessibilityLabel(badge: badge, newerVersionName: newer, modelCaption: caption))
  }

  private func lockLineView(_ line: String) -> some View {
    HStack(spacing: 4) {
      Image(systemName: "lock.fill")
        .font(.system(size: 9, weight: .semibold))
        .accessibilityHidden(true)
      Text(line)
        .lineLimit(1)
    }
    .font(.caption2.weight(.medium))
    .foregroundStyle(ADEColor.textSecondary)
  }

  /// The quiet tag beside an older version's name.
  private var previousVersionTag: some View {
    ADEKitTag(text: "Previous", tone: .neutral, keepsCase: true)
      .layoutPriority(1)
      .accessibilityHidden(true)
  }

  private func modelAccessibilityLabel(
    badge: WorkFreeModelBadge?, newerVersionName: String?, modelCaption: String?
  ) -> String {
    [
      model.displayName,
      cloudRouteBadge,
      adeFree?.isNew == true ? "New" : nil,
      badge?.label,
      newerVersionName.map { "Previous version. \($0) is the newer version" },
      modelCaption,
      skipsBar ? "Unlimited" : adeFree?.cost.label,
      lockLine,
      looksAvailable ? "Available" : "Unavailable",
      isSelected ? "Selected" : nil,
    ]
      .compactMap { $0 }
      .joined(separator: ". ")
  }

  @ViewBuilder
  private var claudeLoginButton: some View {
    let loginProvider = rowTerminalLoginProvider ?? "claude"
    let loginLabel = loginProvider == "codex" ? "Codex" : "Claude"
    Button {
      onClaudeLogin?(loginProvider)
    } label: {
      HStack(spacing: 6) {
        if isClaudeLoginBusy {
          ProgressView()
            .controlSize(.small)
            .tint(ADEColor.textPrimary)
        } else {
          Image(systemName: "terminal.fill")
            .font(.caption.weight(.semibold))
        }
        Text("Login to \(loginLabel)")
          .font(.caption.weight(.bold))
          .lineLimit(1)
      }
    }
    .buttonStyle(ADEKitButtonStyle())
    .disabled(isClaudeLoginBusy)
    .accessibilityLabel("Login to \(loginLabel)")
  }

  @ViewBuilder
  private var piLoginButton: some View {
    Button {
      onPiLogin?()
    } label: {
      HStack(spacing: 6) {
        if isPiLoginBusy {
          ProgressView()
            .controlSize(.small)
            .tint(ADEColor.textPrimary)
        } else {
          Image(systemName: "terminal.fill")
            .font(.caption.weight(.semibold))
        }
        Text("Open Pi /login")
          .font(.caption.weight(.bold))
          .lineLimit(1)
      }
    }
    .buttonStyle(ADEKitButtonStyle())
    .disabled(isPiLoginBusy)
    .accessibilityLabel("Open Pi native login")
  }

  @ViewBuilder
  private var favoriteButton: some View {
    // A connection's own model id says nothing on another payer's page.
    if model.isDirectConnectionModel {
      Color.clear.frame(width: style == .compact ? 30 : 0, height: 30)
    } else {
      favoriteStar
    }
  }

  private var favoriteStar: some View {
    Button {
      onToggleFavorite()
    } label: {
      Image(systemName: isFavorite ? "star.fill" : "star")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(isFavorite ? ADEColor.warningText : ADEColor.textMuted)
        .frame(width: 30, height: 30)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(isFavorite ? "Remove from favorites" : "Add to favorites")
  }

  @ViewBuilder
  private func reasoningPills(tiers: [String]) -> some View {
    let normalizedCurrent = selectedReasoningEffort
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let dense = tiers.count >= 5
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: dense ? 1 : 2) {
        ForEach(tiers, id: \.self) { tier in
          let normalized = tier.lowercased()
          let isActiveTier = normalized == normalizedCurrent
          Button {
            rememberedLinearEffort = normalized
            onSelectReasoning(normalized)
          } label: {
            Text(reasoningLabel(for: tier))
              .font(.system(size: dense ? 11.5 : 12.5, weight: isActiveTier ? .semibold : .medium))
              .foregroundStyle(isActiveTier ? ADEColor.accentText : ADEColor.textSecondary)
              .lineLimit(1)
              .padding(.horizontal, dense ? 8 : 11)
              .frame(minHeight: 32)
              .background {
                if isActiveTier {
                  ADEKitSegmentThumb()
                }
              }
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(isBusy || !model.isAvailable)
          .accessibilityLabel("\(model.displayName) · reasoning \(reasoningLabel(for: tier))")
          .accessibilityAddTraits(isActiveTier ? .isSelected : [])
        }
      }
      .adeKitSegmentTrack()
    }
    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
  }

  @ViewBuilder
  /// Copilot's Auto profiles, in place of the effort pills. Only one profile is
  /// active; a change the runtime has not confirmed yet says so under it.
  private var copilotAutoProfilePills: some View {
    let options = workCopilotAutoTierOptions(reported: model.copilotAutoTiers, selected: selectedCopilotAutoTier)
    let active = options.first { workCopilotAutoTierMatches(selectedCopilotAutoTier, $0.tier) }
    VStack(alignment: .leading, spacing: 4) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(options, id: \.tier) { option in
            let isActiveTier = option.tier == active?.tier
            Button {
              onSelectCopilotAutoTier(option.tier)
            } label: {
              Text(option.label)
                .font(.system(size: 12.5, weight: isActiveTier ? .semibold : .medium))
                .foregroundStyle(isActiveTier ? ADEColor.accentText : ADEColor.textSecondary)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .frame(minHeight: 32)
                .background(isActiveTier ? ADEColor.accent.opacity(0.14) : Color.clear, in: Capsule())
                .opacity(option.enabled ? 1 : 0.4)
            }
            .buttonStyle(.plain)
            .disabled(!option.enabled)
            .accessibilityLabel("\(model.displayName) · Auto profile \(option.label)")
            .accessibilityHint(option.enabled ? (option.multiPass ? "Several passes per message." : "") : (option.reason ?? "Not on this Copilot plan."))
            .accessibilityAddTraits(isActiveTier ? .isSelected : [])
          }
        }
      }
      if copilotAutoTierPending, selectedCopilotAutoTier != nil {
        Text("applies from the next message")
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textMuted)
      } else if active?.multiPass == true {
        Text("Several passes per message")
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textMuted)
      } else if let refused = options.first(where: { !$0.enabled }) {
        Text("\(refused.label): \(refused.reason ?? "not on this plan")")
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(2)
      }
    }
  }

  /// The long-context toggle: the default window on one side, the long window on
  /// the other. Long context costs more per token, so the hint says so.
  private var copilotContextToggle: some View {
    HStack(spacing: 8) {
      ForEach(["default", "long_context"], id: \.self) { tier in
        let isActiveTier = selectedCopilotContextTier == tier
        Button {
          onToggleCopilotContext(tier)
        } label: {
          Text(workCopilotContextTierLabel(
            tier,
            contextWindow: model.contextWindow,
            longContextWindow: model.longContextWindow
          ))
            .font(.system(size: 12.5, weight: isActiveTier ? .semibold : .medium))
            .foregroundStyle(isActiveTier ? ADEColor.accentText : ADEColor.textSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(isActiveTier ? ADEColor.accent.opacity(0.14) : Color.clear, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(model.displayName) · context \(workCopilotContextTierLabel(tier, contextWindow: model.contextWindow, longContextWindow: model.longContextWindow))")
        .accessibilityHint(tier == "long_context" ? "Long context costs more per token." : "Default context window.")
        .accessibilityAddTraits(isActiveTier ? .isSelected : [])
      }
    }
  }

  private var persistentModeToggle: some View {
    Toggle(isOn: Binding(
      get: { isPersistentActive },
      set: { enabled in
        if enabled {
          let current = selectedReasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
          if !current.isEmpty, current != "persistent", linearSupportedTiers.contains(current) {
            rememberedLinearEffort = current
          }
          onSelectReasoning("persistent")
        } else {
          if let remembered = rememberedLinearEffort, linearSupportedTiers.contains(remembered) {
            onSelectReasoning(remembered)
          } else if let fallback = model.defaultReasoningEffort?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                    !fallback.isEmpty,
                    linearSupportedTiers.contains(fallback) {
            onSelectReasoning(fallback)
          } else if let first = linearSupportedTiers.first {
            onSelectReasoning(first)
          }
        }
      }
    )) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Image(systemName: "infinity")
            .font(.caption.weight(.bold))
            .foregroundStyle(isPersistentActive ? ADEColor.warningText : ADEColor.textSecondary)
          Text("Persistent")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
        }
        Text("Keep working autonomously on long-running tasks (up to 24h).")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .toggleStyle(.switch)
    .controlSize(.mini)
    .tint(ADEColor.warning)
    .disabled(isBusy || !model.isAvailable)
    .accessibilityLabel("Persistent mode")
    .accessibilityHint("Keep working autonomously on long-running tasks, up to 24 hours.")
  }

  private var fastModeToggle: some View {
    Toggle(isOn: Binding(
      get: { selectedCodexFastMode },
      set: { onToggleFastMode($0) }
    )) {
      HStack(spacing: 7) {
        Image(systemName: "bolt.fill")
          .font(.caption.weight(.bold))
          .foregroundStyle(selectedCodexFastMode ? ADEColor.warningText : ADEColor.textSecondary)
        Text("Fast mode")
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(selectedCodexFastMode ? ADEColor.warningText : ADEColor.textPrimary)
      }
    }
    .toggleStyle(.switch)
    .controlSize(.mini)
    .tint(ADEColor.accent)
    .disabled(isBusy || !model.isAvailable || !fastModeAllowed)
    .accessibilityLabel("Fast mode \(selectedCodexFastMode ? "on" : "off")")
  }

  private var ultraReasoningWarning: some View {
    Label {
      Text("Ultra delegates to multiple agents and can use limits faster.")
        .font(.caption2)
        .foregroundStyle(ADEColor.textMuted)
    } icon: {
      Image(systemName: "person.3.fill")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.warningText)
    }
    .accessibilityLabel("Ultra delegates to multiple agents and can use limits faster")
  }

  private func reasoningLabel(for tier: String) -> String {
    workReasoningEffortDisplayName(tier)
  }
}

struct ModelPickerCurrentModelBar: View {
  let model: WorkModelOption?
  /// The picked model's name while the list that holds it is not here.
  var fallbackName: String? = nil
  let provider: String
  let reasoningEffort: String
  let fastModeEnabled: Bool
  var messageActions: AnyView? = nil

  private var logoProvider: String {
    model?.provider ?? provider
  }

  private var reasoningLabel: String {
    let effort = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
    return effort.isEmpty ? "Default" : workReasoningEffortDisplayName(effort)
  }

  var body: some View {
    HStack(spacing: 8) {
      info
      if let messageActions { messageActions }
    }
  }

  private var info: some View {
    let badge = model.flatMap { workFreeModelEntry(modelId: $0.factsId)?.badge }
    let caption = model.flatMap { workPiModelContextLabel(for: $0) ?? $0.copilotFacts ?? $0.apiConnectionCaption }
    let name = VStack(alignment: .leading, spacing: 3) {
      ADEEyebrow("Current model")
      modelPickerName(badge: badge) {
        Text(model?.displayName ?? fallbackName ?? "Pick a model")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
      }
      if let caption {
        Text(caption)
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
    }
    return HStack(spacing: 9) {
      WorkProviderBareLogo(
        provider: logoProvider,
        fallbackSymbol: providerIcon(logoProvider),
        tint: providerTint(logoProvider),
        size: 18
      )
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) {
          name
          Spacer(minLength: 0)
          statusBadges
        }
        VStack(alignment: .leading, spacing: 5) {
          name
          statusBadges
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(
      [
        "Current model \(model?.displayName ?? fallbackName ?? "none")",
        caption,
        "reasoning \(reasoningLabel)",
        fastModeAccessibilityLabel,
      ]
      .compactMap { $0 }
      .joined(separator: ", ")
    )
  }

  private var statusBadges: some View {
    HStack(spacing: 5) {
      Text(reasoningLabel)
        .foregroundStyle(ADEColor.accentText)
        .padding(.horizontal, 7)
        .frame(minHeight: 22)
        .background(ADEColor.accent.opacity(0.1), in: Capsule())

      HStack(spacing: 3) {
        Image(systemName: "bolt.fill")
          .font(.system(size: 10, weight: .bold))
        Text(fastModeStatusLabel)
      }
      .foregroundStyle(fastModeEnabled ? ADEColor.warningText : ADEColor.textSecondary)
      .padding(.horizontal, 7)
      .frame(minHeight: 22)
      .background(fastModeEnabled ? ADEColor.warning.opacity(0.1) : ADEKit.track, in: Capsule())
    }
    .font(.caption2.weight(.semibold))
    .lineLimit(1)
  }

  private var fastModeStatusLabel: String {
    if fastModeEnabled { return "Fast on" }
    if model?.supportsCodexFastMode == true { return "Fast off" }
    return "No fast"
  }

  private var fastModeAccessibilityLabel: String {
    if fastModeEnabled { return "fast mode on" }
    if model?.supportsCodexFastMode == true { return "fast mode off" }
    return "fast mode unavailable"
  }
}
