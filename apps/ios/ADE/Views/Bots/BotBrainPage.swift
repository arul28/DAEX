import SwiftUI

// MARK: - Brain

struct BotBrainPage: View {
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

  private var cloudAtRest: Bool { home.kind == .cloud && !home.live }

  private var modelId: String {
    bot.brain?.modelId ?? model.identity?.modelPreferences?.modelId ?? model.identity?.modelPreferences?.model ?? ""
  }

  private var provider: String { model.identity?.modelPreferences?.provider ?? "claude" }
  private var noticeProvider: String? {
    guard let identityProvider = nonEmptyTrimmed(model.identity?.modelPreferences?.provider) else { return nil }
    if let stored = nonEmptyTrimmed(bot.brain?.modelId),
       let identityModel = nonEmptyTrimmed(model.identity?.modelPreferences?.modelId ?? model.identity?.modelPreferences?.model),
       stored != identityModel {
      return nil
    }
    return identityProvider
  }
  private var brainNotice: String? {
    botBrainNotice(bot.brain) ?? botUnattendedSubscriptionNotice(modelId: modelId, provider: noticeProvider)
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.brain.title, subtitle: BotSettingsRoute.brain.subtitle, backdrop: .subtle) {
      if let brainNotice {
        ADENoticeCard(
          title: "Model availability", message: brainNotice,
          icon: "cpu", tint: ADEColor.warning,
          actionTitle: (home.live || cloudAtRest) && !model.isFixture && !busy ? "Pick a model" : nil,
          action: { picking = true }
        )
      }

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
                if let effort = bot.brain?.reasoningEffort ?? model.identity?.reasoningEffort, !effort.isEmpty {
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
          .disabled(!(home.live || cloudAtRest) || busy || model.isFixture)
        }
      }

      if home.live {
        ADESettingsSection("Context") {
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
        }
      }

      if let error {
        ADENoticeCard(
          title: "Couldn't update the brain", message: error,
          icon: "exclamationmark.triangle", tint: ADEColor.danger,
          actionTitle: nil, action: nil, onDismiss: { self.error = nil }
        )
      }
    }
    .task(id: cloudAtRest) {
      if cloudAtRest { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
    }
    .sheet(isPresented: $picking) {
      WorkModelPickerSheet(
        currentModelId: modelId,
        currentProvider: provider,
        currentReasoningEffort: bot.brain?.reasoningEffort ?? "",
        currentCodexFastMode: false,
        cursorAvailabilityMode: .chat,
        lanes: [],
        commandScope: .personal,
        personalMachineKey: cloudAtRest || home.fleetKey == syncService.workspaceMachineKey ? nil : home.fleetKey,
        isBusy: busy,
        modelFilter: { botProviderAllowed($0.provider) },
        cloudCatalog: cloudAtRest ? (cloudLaunches.catalog ?? .pending) : nil,
        onSelect: { option, reasoning, runtimeProvider, _ in
          picking = false
          Task { await choose(option: option, reasoning: reasoning, provider: workNormalizedChatProvider(runtimeProvider)) }
        }
      )
      .environmentObject(syncService)
    }
  }

  private var modelHint: String {
    if home.offline { return "The models live on \(home.label). Pick one once that computer is back." }
    if cloudAtRest { return "Saved to your account now. Its \(Brand.cloudName) computer uses this on its next turn without waking." }
    return "\(bot.name) uses this model on every computer it lives on."
  }

  @MainActor
  private func choose(option: WorkModelOption, reasoning: String?, provider: String) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try await store.write(BotRegistryWrite(
        part: .brain,
        botId: bot.id,
        value: BotBrain(modelId: option.id, reasoningEffort: reasoning).json
      ))
      guard home.live, let current = store.bot(bot.id) else { return }
      var patch = CtoIdentityPatch()
      patch.modelPreferences = CtoModelPreferences(provider: provider, model: option.id, reasoningEffort: reasoning, modelId: option.id)
      try await model.updateIdentity(patch, bot: current, sync: syncService)
      var args: [String: Any] = ["modelId": option.id]
      if let reasoning { args["reasoningEffort"] = reasoning }
      _ = try? await syncService.botsCall(current, method: "chat.updateSession", args: args)
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func runRefresh() async {
    refreshing = true
    error = nil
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
      error = failure.localizedDescription
    }
  }
}
