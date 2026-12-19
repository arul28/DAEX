import SwiftUI

// MARK: - Brain

struct CtoBrainPage: View {
  @AppStorage(StreamerMode.key) private var streamerMode = false
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  @State private var pickingMain = false
  @State private var editingChain = false
  @State private var modelBusy = false
  @State private var refreshState: String? = nil
  @State private var refreshing = false
  @State private var showingHomeChooser = false
  @State private var accounts: [ProviderAccount] = []
  @State private var accountBusy = false
  /// A new main model picked in the picker, handled once the picker is gone.
  @State private var queuedMainPick: CtoMainModelPick?
  /// A new main model that would remove the chain, waiting for the person's yes.
  @State private var confirmingMainPick: CtoMainModelPick?

  private var accent: Color { live.look.ctoAccent }

  /// Active desktop custom provider preset or API-key credential: multi-account
  /// switching applies only to native provider logins.
  private var hasCustomRoute: Bool {
    nonEmptyTrimmed(store.identity?.modelPreferences?.presetId) != nil
      || nonEmptyTrimmed(store.identity?.modelPreferences?.credentialId) != nil
  }

  /// Claude or Codex: the providers with more than one login per machine.
  /// A desktop pick can store the family ("anthropic", "openai"), so it is normalized first.
  private var accountProvider: ProviderAccountProvider? {
    hasCustomRoute ? nil : ProviderAccountProvider(rawValue: providerFamilyKey(mainProvider))
  }
  /// The accounts that can run the CTO. The row shows only with two or more.
  private var usableAccounts: [ProviderAccount] { accounts.filter(\.canTakeChats) }
  private var currentAccountId: String? {
    store.identity?.modelPreferences?.instanceId
      // On a backup the thread runs another login for now.
      ?? (runningOnBackup ? nil : store.ctoSession?.instanceId)
      ?? usableAccounts.first(where: \.isDefault)?.id
  }

  /// The main model is the person's pick (the identity preference), not the
  /// thread's: after a limit the thread can be on a backup for now.
  private var mainModelId: String {
    nonEmptyTrimmed(store.identity?.modelPreferences?.modelId) ?? liveModelId ?? store.identity?.modelPreferences?.model ?? ""
  }

  private var mainProvider: String {
    if let preferences = store.identity?.modelPreferences, nonEmptyTrimmed(preferences.modelId) != nil { return preferences.provider }
    return store.ctoSession?.provider ?? store.fallbackChainView?.provider ?? store.identity?.modelPreferences?.provider ?? "claude"
  }

  private var mainReasoningEffort: String? {
    if let preferences = store.identity?.modelPreferences { return preferences.reasoningEffort }
    return store.ctoSession?.reasoningEffort
  }

  /// The model the CTO's thread runs on now.
  private var liveModelId: String? {
    nonEmptyTrimmed(store.ctoSession?.modelId ?? store.ctoSession?.model) ?? nonEmptyTrimmed(store.fallbackChainView?.modelId)
  }

  private var runningOnBackup: Bool {
    // The chain's place when it is read: a backup can be the main model on another account.
    if let view = store.fallbackChainView { return view.activeStepIndex != nil }
    guard let liveModelId, !mainModelId.isEmpty else { return false }
    return !workModelIdsEquivalent(liveModelId, mainModelId)
  }

  private var chainBackupCount: Int { store.fallbackChainView?.fallbackChain?.steps.count ?? 0 }

  /// The chain has the CTO on a backup: Fast is the thread's, so it can't change until the CTO is back.
  private var mainFastLocked: Bool {
    !store.isFixture && store.fallbackChainView?.fallbackChainState?.origin != nil
  }

  var body: some View {
    List {
      Section {
        Button { pickingMain = true } label: {
          modelRow(provider: mainProvider, modelId: mainModelId, placeholder: "Pick a model", trailing: modelBusy ? AnyView(ProgressView().controlSize(.small)) : AnyView(chevron))
        }
        .buttonStyle(.plain)
        .disabled(modelBusy)
        .accessibilityLabel("Main model, \(mainModelId.isEmpty ? "none" : ctoChainModelName(mainModelId))\(runningOnBackup ? ", on \(ctoChainModelName(liveModelId ?? "")) for now" : "")")
        if !hasCustomRoute, usableAccounts.count >= 2 {
          accountRow
        }
      } header: {
        Text("Main model")
      } footer: {
        Text(botProviderListText(ctoLiveRedirectProviders))
          .lineLimit(2)
      }

      fallbackChainSection

      if store.canRefreshContext {
        Section {
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text("Refresh context").foregroundStyle(ADEColor.textPrimary)
              Text(refreshState ?? "Keeps notes and recent messages")
                .font(.footnote)
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button(refreshing ? "Refreshing…" : "Refresh") {
              Task {
                refreshing = true
                refreshState = await store.refreshContext()
                refreshing = false
              }
            }
            .buttonStyle(.bordered)
            .disabled(refreshing)
          }
        }
      }

      Section {
        homeMachineRow
      } header: {
        Text("Home computer")
      } footer: {
        if !store.isFixture, syncPublishes.service.activeProjectGitOriginUrl == nil {
          Text(ctoHomeNeedsGitOriginMessage)
        }
      }
    }
    .listStyle(.insetGrouped)
    .scrollContentBackground(.hidden)
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .ctoSettingsPage(title: "Brain", store: store)
    .task(id: accountsTaskKey) { await loadAccounts() }
    // Read again when the home changes, or comes online, or learns the calls.
    .task(id: "\(store.fallbackChainAvailability)|\(store.ctoSession?.sessionId ?? "")|\(store.isFixture ? "" : syncPublishes.service.ctoHomeMachineKey ?? "")") {
      await store.loadFallbackChain()
    }
    .sheet(isPresented: $pickingMain, onDismiss: handleQueuedMainPick) {
      WorkModelPickerSheet(
        currentModelId: mainModelId,
        currentProvider: mainProvider,
        currentReasoningEffort: mainReasoningEffort ?? "",
        currentCodexFastMode: store.ctoSession?.effectiveFastMode ?? false,
        // On a backup a Fast change is refused; an unsaved toggle left in the
        // picker would ride along with (and sink) the next thinking-level pick.
        fastModeAllowed: !mainFastLocked,
        lanes: [],
        commandScope: .project,
        isBusy: modelBusy,
        // By the runtime the model runs on (an OpenCode route of a Claude
        // model is OpenCode), as the host checks it.
        modelFilter: ctoCanRunOn,
        cloudCatalog: ctoFixtureModelCatalog(isFixture: store.isFixture),
        catalogMachine: ctoModelCatalogMachine(),
        onSelect: { option, reasoning, runtime, fastMode in
          let pick = CtoMainModelPick(option: option, runtime: runtime, reasoning: reasoning, fastMode: fastMode)
          if workModelIdsEquivalent(option.id, mainModelId) {
            // The thinking level or Fast of the main model: keeps the chain,
            // and the picker stays open for the next tweak.
            Task { @MainActor in await setMain(pick) }
          } else {
            // A new main model: the picker closes, then it asks or applies.
            queuedMainPick = pick
            pickingMain = false
          }
        }
      )
      .environmentObject(syncPublishes.service)
    }
    .alert(
      "Change the main model?",
      isPresented: Binding(get: { confirmingMainPick != nil }, set: { if !$0 { confirmingMainPick = nil } }),
      presenting: confirmingMainPick
    ) { pick in
      Button("Cancel", role: .cancel) {}
      Button("Change model", role: .destructive) {
        Task { @MainActor in await setMain(pick, confirmed: true) }
      }
    } message: { _ in
      Text("This removes the CTO's fallback chain (\(chainBackupCount) backup\(chainBackupCount == 1 ? "" : "s")). Changing only the thinking level keeps it.")
    }
    .sheet(isPresented: $editingChain) {
      if let view = store.fallbackChainView {
        CtoFallbackChainEditor(
          view: view,
          accent: accent,
          isFixture: store.isFixture,
          mainAccountId: currentAccountId,
          onSave: { draft in await store.saveFallbackChain(draft) }
        )
        .environmentObject(syncPublishes.service)
      }
    }
  }

  // MARK: Fallback chain

  @ViewBuilder
  private var fallbackChainSection: some View {
    Section {
      switch store.fallbackChainAvailability {
      case .needsUpdate:
        ctoChainNoteRow(CtoStore.fallbackChainNeedsHomeUpdateMessage, systemImage: "arrow.down.circle")
      case .offline:
        ctoChainNoteRow("Connect the CTO's home machine to see its fallback chain.", systemImage: "wifi.slash")
      case .available:
        if let view = store.fallbackChainView {
          if !view.supported {
            // Only a home from before the CTO's chain refuses one on the CTO.
            ctoChainNoteRow(CtoStore.fallbackChainNeedsHomeUpdateMessage, systemImage: "arrow.down.circle")
          } else {
            CtoFallbackChainStatus(view: view, accent: accent)
            ForEach(Array((view.fallbackChain?.steps ?? []).enumerated()), id: \.offset) { index, step in
              CtoFallbackStepSummaryRow(step: step, index: index, isActive: view.activeStepIndex == index, accent: accent)
            }
            Button { editingChain = true } label: {
              Label(view.fallbackChain == nil ? "Add a backup" : "Edit the chain", systemImage: view.fallbackChain == nil ? "plus" : "slider.horizontal.3")
                .foregroundStyle(accent)
                .frame(minHeight: 44, alignment: .leading)
            }
          }
        } else if let error = store.fallbackChainError {
          HStack(spacing: 12) {
            Text(error)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button("Retry") { Task { await store.loadFallbackChain() } }
              .buttonStyle(.bordered)
              .frame(minHeight: 44)
          }
        } else {
          HStack {
            Spacer()
            ProgressView().accessibilityLabel("Loading the fallback chain")
            Spacer()
          }
          .frame(minHeight: 44)
        }
      }
    } header: {
      Text("Fallback chain")
    } footer: {
      if let chain = store.fallbackChainView?.fallbackChain, store.fallbackChainAvailability == .available {
        Text(ctoChainEndSummary(chain))
      } else if store.fallbackChainAvailability == .available, store.fallbackChainView?.supported == true {
        Text("Backups the CTO moves to, in order, when its model stops at a limit.")
      }
    }
  }

  private var chevron: some View {
    Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(ADEColor.textMuted)
  }

  private func modelRow(provider: String, modelId: String, placeholder: String, trailing: AnyView) -> some View {
    HStack(spacing: 12) {
      WorkProviderLogo(provider: provider, size: 30)
      VStack(alignment: .leading, spacing: 2) {
        Text(modelId.isEmpty ? placeholder : ctoChainModelName(modelId))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if runningOnBackup, let liveModelId {
          Text("On \(ctoChainModelName(liveModelId)) for now")
            .font(.footnote)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 8)
      trailing
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
  }

  /// Which account runs the main model. Same conversation on every account:
  /// the host moves the thread, it does not start a new one.
  private var accountRow: some View {
    let current = usableAccounts.first { $0.id == currentAccountId }
    return ADEMenu {
      ForEach(usableAccounts) { account in
        Button {
          Task { await setAccount(account) }
        } label: {
          if account.id == currentAccountId {
            Label(account.displayName(masked: streamerMode, in: accounts), systemImage: "checkmark")
          } else {
            Text(account.displayName(masked: streamerMode, in: accounts))
          }
        }
      }
    } label: {
      HStack(spacing: 12) {
        Image(systemName: "person.crop.circle")
          .font(.system(size: 18))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 30)
        Text("Account").foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 8)
        if accountBusy {
          ProgressView().controlSize(.small)
        } else {
          Text(current?.displayName(masked: streamerMode, in: accounts) ?? "Default")
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.middle)
          Image(systemName: "chevron.up.chevron.down")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .disabled(accountBusy || modelBusy)
    .accessibilityLabel("Account, \(current?.displayName(masked: streamerMode, in: accounts) ?? "default")")
  }

  /// The home and the provider the account list belongs to: either changing reads it again.
  private var accountsTaskKey: String {
    "\(store.isFixture ? "" : syncPublishes.service.ctoHomeMachineKey ?? "")|\(providerFamilyKey(mainProvider))|\(hasCustomRoute)"
  }

  @MainActor
  private func loadAccounts() async {
    let key = accountsTaskKey
    // Another home's logins are never offered while this one's are read.
    accounts = []
    guard let provider = accountProvider else { return }
    let read = await ctoChainLoadAccounts(provider, isFixture: store.isFixture)
    guard !Task.isCancelled, key == accountsTaskKey else { return }
    accounts = read
  }

  @MainActor
  private func setAccount(_ account: ProviderAccount) async {
    guard account.id != currentAccountId, var preferences = store.identity?.modelPreferences else { return }
    accountBusy = true
    defer { accountBusy = false }
    preferences.instanceId = account.id
    var patch = CtoIdentityPatch()
    patch.modelPreferences = preferences
    guard await store.updateIdentity(patch) else { return }
    if !store.isFixture {
      // The host moves the thread on ensure, or when the next turn starts if one is running.
      _ = try? await store.ensureCurrentCtoSession()
      await store.reloadIdentity()
    }
    ADEHaptics.light()
  }

  /// A new main model, once its picker has closed: with a chain, a model that
  /// is neither the main nor the backup the CTO runs on now asks first (the
  /// change removes the chain). The backup it is on becomes the main and the
  /// chain stays.
  @MainActor
  private func handleQueuedMainPick() {
    guard let pick = queuedMainPick else { return }
    queuedMainPick = nil
    // `setMain` asks first when the change removes a chain (read when it runs).
    Task { @MainActor in await setMain(pick) }
  }

  /// Desktop `CtoPage.handleModelChange`: the identity preference first (the
  /// lasting record of the pick), then the thread. On a backup, a thinking
  /// level change of the main model waits in the preference for the chain's
  /// return, since moving the thread now would be a model change.
  @MainActor
  private func setMain(_ pick: CtoMainModelPick, confirmed: Bool = false) async {
    // One pick at a time: the reads below wait on the home, and a second pick
    // in that wait could save before this one and then be overwritten by it.
    guard !modelBusy else { return }
    modelBusy = true
    defer { modelBusy = false }
    // The chain may have moved the CTO since this page read it: read the
    // session and the chain again before deciding (as desktop does), so a
    // thinking-level change never goes to a thread now on a backup.
    if !store.isFixture, store.fallbackChainAvailability == .available {
      do {
        guard try await store.ensureCurrentCtoSession() != nil else {
          store.errorText = "The CTO moved to another home. Try again."
          ADEHaptics.error()
          return
        }
      } catch {
        store.errorText = ctoShortError(error, fallback: "Couldn't read the CTO's chat, so the main model stays as it is.")
        ADEHaptics.error()
        return
      }
      store.fallbackChainError = nil
      await store.loadFallbackChain()
      // A failed read leaves the old chain on screen: it can't decide this.
      if store.fallbackChainError != nil {
        store.errorText = "Couldn't read the fallback chain, so the main model stays as it is. Try again in a moment."
        ADEHaptics.error()
        return
      }
    }
    // Whether the chain stays turns on the chain's place and size: until the
    // home answers for them, nothing changes (as a chain save waits).
    if !store.isFixture, store.fallbackChainAvailability == .available, store.fallbackChainView == nil {
      store.errorText = "The fallback chain hasn't loaded, so the main model stays as it is. Try again in a moment."
      ADEHaptics.error()
      return
    }
    // Asked here, on the chain as it is now (it may have loaded since the
    // pick): a new model that is neither the main nor the backup the CTO
    // runs on removes the chain.
    if !confirmed, chainBackupCount > 0,
       !workModelIdsEquivalent(pick.option.id, mainModelId),
       !workModelIdsEquivalent(pick.option.id, liveModelId) {
      confirmingMainPick = pick
      return
    }
    let option = pick.option
    // The CTO runs only where a message can join a running turn: refused
    // before anything is saved, so a pick it can't run never becomes the main.
    guard providerSupportsLiveRedirect(pick.runtime) else {
      store.errorText = "The CTO can't run on \(option.displayName). Pick another model."
      ADEHaptics.error()
      return
    }
    let previous = store.identity?.modelPreferences
    let previousMainId = mainModelId
    let reasoning = nonEmptyTrimmed(pick.reasoning)
    let keepsSameMainModel = previous != nil && workModelIdsEquivalent(option.id, previousMainId)
    let previousRuntime = previous.map { ctoRuntimeProvider(modelId: $0.modelId, provider: $0.provider) }
    let previousNativeModelRuntime = previous?.modelId.flatMap { workResolveCliProvider(for: $0, provider: "") }
    let isReasoningOrFastEdit = keepsSameMainModel && (
      reasoning != nonEmptyTrimmed(previous?.reasoningEffort)
      || store.ctoSession.map { pick.fastMode != $0.effectiveFastMode } == true
    )
    let preservesPresetRuntime = previousRuntime == pick.runtime
      || (isReasoningOrFastEdit && previousNativeModelRuntime == pick.runtime)
    let preservedPresetId = keepsSameMainModel && preservesPresetRuntime ? nonEmptyTrimmed(previous?.presetId) : nil
    let preservedCredentialId: String? = {
      guard keepsSameMainModel, preservedPresetId == nil, let previous,
            previousRuntime == pick.runtime else {
        return nil
      }
      return nonEmptyTrimmed(previous.credentialId)
    }()
    var preferences = CtoModelPreferences(
      provider: preservedPresetId != nil ? (previous?.provider ?? pick.runtime) : pick.runtime,
      model: preservedPresetId != nil ? (previous?.model ?? ctoModelPreferenceName(option.id)) : ctoModelPreferenceName(option.id),
      reasoningEffort: reasoning,
      modelId: option.id,
      presetId: preservedPresetId,
      credentialId: preservedCredentialId
    )
    // The login stays when the runtime does (the host keeps it on a patch without one).
    if let previous, preservedPresetId == nil, preservedCredentialId == nil,
       ctoRuntimeProvider(modelId: previous.modelId, provider: previous.provider) == pick.runtime {
      preferences.instanceId = previous.instanceId
    }
    var patch = CtoIdentityPatch()
    patch.modelPreferences = preferences
    // Fast is the thread's, not the preference's: on a backup it is not sent.
    // A pick that changes only Fast saves nothing (no "Saved" for a dropped
    // change); one that also changes the thinking level saves that.
    let fastRejected = mainFastLocked
      && workModelIdsEquivalent(option.id, previousMainId)
      && store.ctoSession.map { pick.fastMode != $0.effectiveFastMode } == true
    if fastRejected, reasoning == nonEmptyTrimmed(previous?.reasoningEffort) {
      store.errorText = "Fast can't change while the CTO runs on a backup. Change it once it is back on its own model."
      ADEHaptics.error()
      return
    }

    // Refused, too, when the CTO moved home while it saved: the chat update
    // below then never goes to another home than the preference.
    let homeAtPick = store.homeToken
    guard await store.updateIdentity(patch, announcesSaved: false) else { return }
    if store.isFixture {
      applyFixtureMainPick(option, previousMainId: previousMainId)
      store.savedTick += 1
      ADEHaptics.light()
      return
    }
    guard let sync = SyncService.shared else { return }
    // True until the chat is switched (or found and left on its backup): a
    // failure before then leaves only the preference saved.
    var switchingChat = true
    do {
      let session: AgentChatSessionSummary
      if let existing = store.ctoSession {
        session = existing
      } else if let ensured = try await store.ensureCurrentCtoSession() {
        session = ensured
      } else {
        throw NSError(domain: "ADE", code: 14, userInfo: [NSLocalizedDescriptionKey: "The CTO moved to another home. Try again."])
      }
      let keepsChainStep = store.fallbackChainView?.fallbackChainState?.origin != nil
        && workModelIdsEquivalent(option.id, previousMainId)
      if !keepsChainStep {
        let sameModel = workModelIdsEquivalent(option.id, session.modelId ?? session.model)
          || (preservedPresetId != nil && session.presetId == preservedPresetId)
          || (preservedCredentialId != nil && session.credentialId == preservedCredentialId)
        let nextReasoning = reasoning ?? ""
        _ = try await sync.updateChatSession(
          sessionId: session.sessionId,
          modelId: sameModel && (preservedPresetId != nil || preservedCredentialId != nil) ? nil : option.id,
          // As on desktop: the effort goes with the model the thread already runs.
          reasoningEffort: sameModel && nextReasoning != (session.reasoningEffort ?? "") ? nextReasoning : nil,
          codexFastMode: pick.fastMode == session.effectiveFastMode ? nil : pick.fastMode
        )
      }
      switchingChat = false
      try await store.ensureCurrentCtoSession()
      await store.reloadIdentity()
      // A model change removes the chain, a move to its backup clears the return: read it again.
      await store.loadFallbackChain()
      // A move while the chat switched: the new home never got this pick.
      guard store.isStillHome(homeAtPick) else {
        store.errorText = "The CTO moved to another home while this saved. Check its model there."
        ADEHaptics.error()
        return
      }
      if fastRejected {
        store.errorText = "Saved the thinking level. Fast can't change while the CTO runs on a backup."
        ADEHaptics.error()
        return
      }
      store.savedTick += 1
      ADEHaptics.light()
    } catch {
      if switchingChat {
        // The preference names the new model but the chat did not switch:
        // show what the home holds now (its next ensure moves the chat).
        _ = try? await store.ensureCurrentCtoSession()
        await store.reloadIdentity()
        await store.loadFallbackChain()
        store.errorText = "Saved as the main model, but the chat didn't switch: \(ctoShortError(error, fallback: "no answer"))"
      } else {
        store.errorText = ctoShortError(error, fallback: "Couldn't switch the model")
      }
      ADEHaptics.error()
    }
  }

  /// What the home does to the chain, for the fixture: a new model removes
  /// it; the backup the CTO is on becomes the main and the chain stays.
  @MainActor
  private func applyFixtureMainPick(_ option: WorkModelOption, previousMainId: String) {
    guard var view = store.fallbackChainView else { return }
    if workModelIdsEquivalent(option.id, view.modelId) {
      view.fallbackChainState = nil
    } else if !workModelIdsEquivalent(option.id, previousMainId) {
      view.fallbackChain = nil
      view.fallbackChainState = nil
      view.provider = providerFamilyKey(option.provider)
      view.modelId = option.id
    }
    store.fallbackChainView = view
  }

  @ViewBuilder
  private var homeMachineRow: some View {
    if store.isFixture {
      HStack(spacing: 12) {
        Image(systemName: "desktopcomputer").foregroundStyle(ADEColor.textSecondary).frame(width: 30)
        Text("This Mac").foregroundStyle(ADEColor.textPrimary)
        Spacer()
      }
    } else {
      let sync = syncPublishes.service
      let canChoose = sync.supportsRemoteAction("cto.setHomeMachine")
      Button { showingHomeChooser = true } label: {
        HStack(spacing: 12) {
          Image(systemName: sync.ctoHomeIsCloudComputer ? "cloud" : "desktopcomputer")
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 30)
          VStack(alignment: .leading, spacing: 2) {
            Text(ctoHomeRowName(sync))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
            if sync.ctoHomeIsCloudComputer {
              Text(Brand.cloudName)
                .font(.footnote)
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
            }
          }
          Spacer(minLength: 8)
          if canChoose {
            Image(systemName: "chevron.up.chevron.down")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!canChoose)
      .accessibilityLabel("Home computer, \(ctoHomeRowName(sync))")
      .sheet(isPresented: $showingHomeChooser) {
        CtoHomeChooserSheet(
          look: live.look,
          name: live.name,
          currentName: sync.ctoHomeNeedsChoice ? nil : ctoHomeRowName(sync),
          blockedReason: sync.activeProjectGitOriginUrl == nil ? ctoHomeNeedsGitOriginMessage : nil,
          onChoose: { option in
            let previousHome = sync.ctoHomeMachineKey
            let note = try await ctoChooseHome(option, sync: sync)
            // The CTO's chat and chain live on the new home now: read them there.
            if sync.ctoHomeMachineKey != previousHome { await store.rebindAfterHomeChange() }
            await store.reloadIdentity()
            store.savedTick += 1
            return note
          }
        )
      }
    }
  }
}

/// One pick from the Brain page's main model picker.
struct CtoMainModelPick {
  let option: WorkModelOption
  /// The runtime the picked entry runs on (the picker's answer, else the entry's own).
  let runtime: String
  let reasoning: String?
  let fastMode: Bool

  init(option: WorkModelOption, runtime: String?, reasoning: String?, fastMode: Bool) {
    self.option = option
    self.runtime = ctoRuntimeProvider(for: option, picked: runtime)
    self.reasoning = reasoning
    self.fastMode = fastMode
  }
}

/// Desktop stores the bare model name in `modelPreferences.model` while the
/// catalog id is `family/model`.
func ctoModelPreferenceName(_ modelId: String) -> String {
  modelId.split(separator: "/").last.map(String.init) ?? modelId
}
