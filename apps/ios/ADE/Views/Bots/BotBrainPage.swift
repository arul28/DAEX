import SwiftUI

// MARK: - General

/// Settings › General (desktop `CtoSettingsPage` General): the model first,
/// then the name, look and personality, then Advanced. The model is the
/// registry's `brain` row; the wire name stays.
struct BotGeneralPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var store = BotsStore.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared
  @State private var picking = false
  @State private var busy = false
  @State private var refreshing = false
  @State private var refreshStatus: String?
  @State private var error: String?
  @State private var refreshError: String?
  /// A model DAEX Cloud can't run as picked. Nothing was saved; the key notice is about it.
  @State private var refusedPick: Pick?

  private struct Pick: Equatable {
    var modelId: String
    var reasoning: String?
    var provider: String
  }

  private var cloudAtRest: Bool { home.kind == .cloud && !home.live }

  private var modelId: String {
    bot.brain?.modelId ?? model.identity?.modelPreferences?.modelId ?? model.identity?.modelPreferences?.model ?? ""
  }

  /// What the live home says it runs: a remembered answer of a resting one may be old.
  private var livePreferences: CtoModelPreferences? {
    guard let preferences = model.identity?.modelPreferences, home.live else { return nil }
    guard let stored = nonEmptyTrimmed(bot.brain?.modelId) else { return preferences }
    return workModelIdsEquivalent(stored, preferences.modelId ?? preferences.model) ? preferences : nil
  }

  /// The runtime of the model on screen, never another model's. "unknown" draws a plain mark.
  private var provider: String {
    let live = nonEmptyTrimmed(livePreferences?.provider)
    guard !modelId.isEmpty else { return live ?? "unknown" }
    return workComposerRuntimeProvider(forModelId: modelId, currentProvider: live.map(providerFamilyKey) ?? "unknown")
  }

  private var savedEffort: String? { bot.brain?.reasoningEffort ?? model.identity?.reasoningEffort }

  /// The saved model with its key choice, as every screen and write reads it.
  private var brain: BotBrain {
    let useApiKey = bot.brain?.useApiKey == true || BotRegistry.usesApiKey(livePreferences)
    return BotBrain(modelId: nonEmptyTrimmed(modelId), reasoningEffort: savedEffort, useApiKey: useApiKey ? true : nil)
  }

  private var onCloud: Bool { bot.home?.isCloud ?? (home.kind == .cloud) }
  private var canChange: Bool { (home.live || cloudAtRest) && !busy && !model.isFixture }

  /// What the key notice is about: the pick that wasn't saved, else the saved model.
  private var route: BotCloudRoute {
    guard onCloud else { return .open }
    return BotCloudKeys.route(refusedPick.map { BotBrain(modelId: $0.modelId, reasoningEffort: $0.reasoning) } ?? brain)
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.general.title, subtitle: BotSettingsRoute.general.subtitle, backdrop: .subtle) {
      ADESettingsSection("Model", hint: modelHint) {
        ADESettingsRows {
          Button {
            picking = true
          } label: {
            HStack(spacing: 12) {
              WorkProviderBareLogo(provider: provider, fallbackSymbol: providerIcon(provider), tint: providerTint(provider), size: 20)
                .frame(width: 36, height: 36)
                .background(bot.look.tintColor.opacity(0.10), in: Circle())
                .overlay(ADEKitRim(shape: Circle(), tint: bot.look.tintColor))
              VStack(alignment: .leading, spacing: 2) {
                Text("Main model")
                  .font(.system(size: 12))
                  .foregroundStyle(ADEColor.textSecondary)
                Text(modelId.isEmpty ? "Pick a model" : (workKnownModelDisplayName(modelId) ?? prettyWorkChatModelName(modelId)))
                  .font(.system(size: 15, weight: .medium))
                  .foregroundStyle(ADEColor.textPrimary)
                if let effort = savedEffort, !effort.isEmpty {
                  Text("Thinking: \(effort.capitalized)")
                    .font(.system(size: 12.5))
                    .foregroundStyle(ADEColor.textSecondary)
                }
              }
              .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 8)
              if busy {
                ADELoadingIndicator(compact: true)
              } else {
                ADESettingsChevron()
              }
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
          .disabled(!canChange)
        }
        if route != .open {
          BotCloudKeyNotice(
            route: route,
            unsavedModel: refusedPick.map { workKnownModelDisplayName($0.modelId) ?? prettyWorkChatModelName($0.modelId) },
            disabled: !canChange && !model.isFixture,
            isFixture: model.isFixture,
            onUseSubscription: brain.useApiKey == true ? {
              Task { await save(Pick(modelId: modelId, reasoning: savedEffort, provider: provider), useKey: false) }
            } : nil
          ) {
            let pick = refusedPick ?? Pick(modelId: modelId, reasoning: savedEffort, provider: provider)
            Task { await save(pick, useKey: true) }
          }
        } else if !onCloud, brain.useApiKey == true, let native = BotRegistry.nativeProvider(modelId: modelId) {
          ADESettingsNotice(
            message: "Uses your \(native.keyVendor) API key, billed separately.",
            tone: .neutral,
            actionTitle: canChange ? "Use subscription" : nil,
            action: { Task { await save(Pick(modelId: modelId, reasoning: savedEffort, provider: provider), useKey: false) } }
          )
        }
        if let modelNotice = botBrainNotice(bot.brain) {
          ADENoticeCard(
            title: "Model availability", message: modelNotice,
            icon: "cpu", tint: ADEColor.warning,
            actionTitle: canChange ? "Pick a model" : nil,
            action: { picking = true }
          )
        }
        if let error {
          ADENoticeCard(
            title: "Couldn't save the model", message: error,
            icon: "exclamationmark.triangle", tint: ADEColor.danger,
            actionTitle: nil, action: nil, onDismiss: { self.error = nil }
          )
        }
      }

      BotLookSections(bot: bot, model: model)

      if home.live {
        ADESettingsSection("Advanced") {
          ADESettingsRows {
            HStack(spacing: 12) {
              ADESettingsIconTile(symbol: "arrow.clockwise", tint: .teal, size: 36)
              VStack(alignment: .leading, spacing: 3) {
                Text("Refresh context")
                  .font(.subheadline.weight(.medium))
                  .foregroundStyle(ADEColor.textPrimary)
                Text(refreshStatus ?? "Keeps notes and recent messages")
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
              Button(refreshing ? "Refreshing…" : "Refresh") {
                Task { await runRefresh() }
              }
              .buttonStyle(ADEKitButtonStyle())
              .disabled(refreshing || model.isFixture)
            }
            .padding(ADEKit.inset)
          }
          if let refreshError {
            ADENoticeCard(
              title: "Couldn't refresh context", message: refreshError,
              icon: "exclamationmark.triangle", tint: ADEColor.danger,
              actionTitle: nil, action: nil, onDismiss: { self.refreshError = nil }
            )
          }
        }
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task(id: cloudAtRest) {
      if cloudAtRest { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
    }
    .sheet(isPresented: $picking) {
      WorkModelPickerSheet(
        currentModelId: modelId,
        currentProvider: workNormalizedChatProvider(provider),
        currentReasoningEffort: savedEffort ?? "",
        currentCodexFastMode: false,
        launchAvailabilityMode: .chat,
        lanes: [],
        commandScope: .personal,
        personalMachineKey: cloudAtRest || home.fleetKey == syncService.workspaceMachineKey ? nil : home.fleetKey,
        isBusy: busy,
        modelFilter: { botProviderAllowed($0.provider) },
        cloudCatalog: cloudAtRest ? (cloudLaunches.catalog ?? .pending) : nil,
        onSelect: { option, reasoning, runtimeProvider, _ in
          picking = false
          Task { await save(Pick(modelId: option.id, reasoning: reasoning, provider: workNormalizedChatProvider(runtimeProvider))) }
        }
      )
      .environmentObject(syncService)
    }
  }

  private var modelHint: String {
    if home.offline { return "The models live on \(home.label). Pick one once that computer is back." }
    if cloudAtRest { return "Saved to your account now. Its \(Brand.cloudName) computer uses this on its next turn without waking." }
    return "\(bot.name) uses this model for new turns."
  }

  /// `useKey`: the person's own choice; nil keeps the key they chose before
  /// while the model stays with the same provider.
  @MainActor
  private func save(_ pick: Pick, useKey: Bool? = nil) async {
    guard !busy, !model.isFixture else { return }
    busy = true
    error = nil
    refusedPick = nil
    defer { busy = false }
    let previous = livePreferences
    let sameModel = workModelIdsEquivalent(pick.modelId, modelId)
    let usesKey = useKey ?? BotRegistry.keepsApiKey(brain, next: pick.modelId)
    do {
      let write = BotRegistryWrite(
        part: .brain,
        botId: bot.id,
        value: BotBrain(modelId: pick.modelId, reasoningEffort: pick.reasoning, useApiKey: usesKey ? true : nil).json
      )
      try await store.write([write], expecting: usesKey || useKey != nil ? bot : nil)
      guard home.live, let current = store.bot(bot.id), current.id == bot.id, current.home == bot.home else { return }
      var preferences = CtoModelPreferences(provider: pick.provider, model: pick.modelId, reasoningEffort: pick.reasoning, modelId: pick.modelId)
      if usesKey {
        preferences.credentialId = BotRegistry.defaultCredentialId
      } else if useKey == nil, sameModel, let previous {
        // A thinking-level change keeps the account, preset or key it runs on.
        preferences = previous
        preferences.reasoningEffort = pick.reasoning
      }
      var patch = CtoIdentityPatch()
      patch.modelPreferences = preferences
      try await model.updateIdentity(patch, bot: current, sync: syncService)
      // The chat follows the identity, its key included. A model update on the
      // chat alone would lose the key.
      _ = try? await syncService.botsCall(current, method: "ensureSession")
    } catch is BotCloudRouteRefusal {
      refusedPick = pick
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func runRefresh() async {
    refreshing = true
    refreshError = nil
    defer { refreshing = false }
    do {
      let result = try await model.refreshContext(bot: bot, sync: syncService)
      if result.refreshed {
        refreshStatus = "Refreshed"
        ADEHaptics.success()
      } else {
        refreshStatus = result.reason ?? "Not refreshed"
      }
    } catch let failure {
      refreshError = failure.localizedDescription
    }
  }
}

// MARK: - What a scout runs on, on DAEX Cloud

/// One line under a scout's model on DAEX Cloud, with at most one action:
/// connect the subscription, use the account's key, add or replace it in
/// Provider settings, or check again. Picking another model is the model row's
/// own tap. Nothing picks the key but the person's tap on "Use API key".
struct BotCloudKeyNotice: View {
  let route: BotCloudRoute
  /// The picked model that wasn't saved, when the notice is about it.
  var unsavedModel: String? = nil
  var disabled = false
  /// Preview screens read nothing.
  var isFixture = false
  /// Back from the key to the subscription. Offered only while its plan is on.
  var onUseSubscription: (() -> Void)? = nil
  let onUseKey: () -> Void
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var checking = true
  @State private var settingsOpen = false
  @State private var connecting: CloudPlanProvider?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      switch route {
      case .open:
        EmptyView()
      case .onPlan(let plan):
        if CloudPlan.runs(plan) {
          ADESettingsNotice(message: CloudPlan.unattendedLine(plan), tone: .ok)
        } else if checking && !isFixture {
          ADESettingsNotice(message: "Checking your \(plan.accountName) subscription…", tone: .neutral)
        } else {
          ADESettingsNotice(message: CloudPlan.unattendedLine(plan), actionTitle: "Connect \(plan.accountName)", action: { connecting = plan })
        }
      case .onKey(let provider):
        let back = subscriptionAction(provider)
        ADESettingsNotice(message: "Uses your \(provider.keyVendor) API key, billed separately.", tone: .ok,
                          actionTitle: back == nil ? nil : "Use subscription", action: back)
      case .offersKey:
        ADESettingsNotice(message: message, actionTitle: "Use API key", action: onUseKey)
      case .blocked(let provider, .unknown):
        if checking && !isFixture {
          ADESettingsNotice(message: "Checking your \(provider.keyVendor) API key…", tone: .neutral)
        } else {
          ADESettingsNotice(message: message, actionTitle: "Check again", action: { Task { await check() } })
          if let back = subscriptionAction(provider) {
            Button("Use subscription", action: back)
              .font(.footnote.weight(.medium))
              .padding(.horizontal, 14)
              .padding(.bottom, 8)
          }
        }
      case .blocked(let provider, _):
        ADESettingsNotice(message: message, actionTitle: "Provider settings", action: { settingsOpen = true })
        if let back = subscriptionAction(provider) {
          Button("Use subscription", action: back)
            .font(.footnote.weight(.medium))
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
        }
      }
    }
    .disabled(disabled)
    .task { await check() }
    .sheet(isPresented: $settingsOpen, onDismiss: { Task { await check() } }) {
      NavigationStack {
        SettingsProvidersPage(syncService: SyncMenuSafePublisher.shared.service)
      }
    }
    .sheet(item: $connecting, onDismiss: { Task { await check() } }) { CloudPlanSheet(plan: $0) }
  }

  private func subscriptionAction(_ provider: BotNativeProvider) -> (() -> Void)? {
    CloudPlan.isOn(provider.rawValue) ? onUseSubscription : nil
  }

  private var message: String {
    let reason = route.refusal ?? ""
    return unsavedModel.map { "\($0) wasn't saved. \(reason)" } ?? reason
  }

  private func check() async {
    guard !isFixture else { return }
    checking = true
    await BotCloudKeys.load(again: true)
    checking = false
  }
}
