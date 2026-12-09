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
  private var brainNotice: String? { botBrainNotice(bot.brain) }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.brain.title, subtitle: BotSettingsRoute.brain.subtitle) {
      if let brainNotice {
        ADESettingsNotice(message: brainNotice, tone: .warn)
      }

      ADESettingsSection("Model", hint: modelHint) {
        ADESettingsRows {
          Button {
            picking = true
          } label: {
            HStack(spacing: 12) {
              WorkProviderBareLogo(provider: provider, fallbackSymbol: providerIcon(provider), tint: providerTint(provider), size: 18)
                .frame(width: 28, height: 28)
                .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              VStack(alignment: .leading, spacing: 2) {
                Text("Main model")
                  .font(.system(size: 12))
                  .foregroundStyle(ADEColor.textMuted)
                Text(modelId.isEmpty ? "Pick a model" : (workKnownModelDisplayName(modelId) ?? prettyWorkChatModelName(modelId)))
                  .font(.system(size: 15, weight: .medium))
                  .foregroundStyle(ADEColor.textPrimary)
                if let effort = bot.brain?.reasoningEffort ?? model.identity?.reasoningEffort, !effort.isEmpty {
                  Text("Thinking: \(effort.capitalized)")
                    .font(.system(size: 12.5))
                    .foregroundStyle(ADEColor.textSecondary)
                }
              }
              Spacer(minLength: 8)
              if busy {
                ProgressView().controlSize(.small)
              } else {
                ADESettingsChevron()
              }
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .disabled(!(home.live || cloudAtRest) || busy || model.isFixture)
        }
      }

      if home.live {
        ADESettingsSection("Context") {
          ADESettingsRows {
            ADESettingsRow(
              title: "Refresh context",
              hint: refreshStatus ?? "Keeps notes and recent messages",
              symbol: "arrow.clockwise",
              tint: .teal
            ) {
              Button(refreshing ? "Refreshing…" : "Refresh") {
                Task { await runRefresh() }
              }
              .buttonStyle(ADEKitButtonStyle())
              .disabled(refreshing || model.isFixture)
            }
          }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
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
        personalMachineKey: cloudAtRest || home.fleetKey == syncService.focusedMachineKey ? nil : home.fleetKey,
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
