import SwiftUI
import UIKit

// A scout's settings (desktop `BotSettings` + `CtoSettingsPage`), built on the
// Main Settings design system (`ADEKitSettings` + `DuoSettingsSplit`):
//   Identity     Look (name, animal, colour, personality), Instructions (+ full prompt)
//   Intelligence Brain (model, refresh context, cross-machine), Memory (rules, skills, notes,
//                about you, open work, archive), Routines (upcoming, run now, cancel, recently ran)
//   Workspace    Computer (move), Project (+ main scout), Notifications (mute)
//   Danger zone  Delete
//
// - Name, look, personality, brain, project, mute and delete live in account registry rows:
//   saved from anywhere, also while the home rests or is off.
// - Memory, skills, routines, instructions, context refresh and prompt live on the home
//   machine and go through `bots.call`.

enum BotSettingsRoute: String, CaseIterable, Identifiable, Hashable {
  case look, instructions, brain, memory, routines, home, project, notifications

  var id: String { rawValue }

  var title: String {
    switch self {
    case .look: return "Look"
    case .instructions: return "Instructions"
    case .brain: return "Brain"
    case .memory: return "Memory"
    case .routines: return "Routines"
    case .home: return "Computer"
    case .project: return "Project"
    case .notifications: return "Notifications"
    }
  }

  var subtitle: String {
    switch self {
    case .look: return "Name, face, colour and how it talks."
    case .instructions: return "Standing guidance read on every turn."
    case .brain: return "Model, reasoning and context."
    case .memory: return "Rules, skills, notes, open work and archive."
    case .routines: return "Scheduled check-ins and recurring work."
    case .home: return "Where this \(Brand.botNoun) runs its chat, tools and routines."
    case .project: return "Default repository and main \(Brand.botNoun) placement."
    case .notifications: return "Sound, push alerts and unread badges."
    }
  }

  var symbol: String {
    switch self {
    case .look: return "paintpalette"
    case .instructions: return "text.alignleft"
    case .brain: return "cpu"
    case .memory: return "bookmark"
    case .routines: return "arrow.triangle.2.circlepath"
    case .home: return "desktopcomputer"
    case .project: return "folder"
    case .notifications: return "bell"
    }
  }

  var tint: ADESettingsTint {
    switch self {
    case .look: return .pink
    case .instructions: return .violet
    case .brain: return .blue
    case .memory: return .amber
    case .routines: return .green
    case .home: return .teal
    case .project: return .blue
    case .notifications: return .red
    }
  }

  static func from(title: String) -> BotSettingsRoute {
    allCases.first { $0.title == title } ?? .look
  }
}

struct BotSettingsScreen: View {
  let botId: String
  @ObservedObject var model: BotPageModel
  var fixture: BotScreenFixture? = nil
  var initialRoute: BotSettingsRoute? = nil
  let onDeleted: () -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var store = BotsStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duo
  @State private var openPageTitle: String?
  @State private var pendingDelete: BotSummary?
  @State private var deleteError: String?

  private var bot: BotSummary? { fixture?.bot ?? store.bot(botId) }

  var body: some View {
    Group {
      if let bot {
        if duo.isWide {
          DuoSettingsSplit(
            onClose: { dismiss() },
            landingTitle: (initialRoute ?? .look).title,
            openPage: $openPageTitle
          ) {
            home(bot)
          } landing: {
            BotSettingsPage(route: initialRoute ?? .look, botId: botId, model: model, fixture: fixture)
          } page: { title in
            BotSettingsPage(route: BotSettingsRoute.from(title: title), botId: botId, model: model, fixture: fixture)
          }
        } else {
          NavigationStack(path: Binding(
            get: { openPageTitle.map { [$0] } ?? [] },
            set: { openPageTitle = $0.first }
          )) {
            home(bot)
              .environment(\.settingsRootPush, SettingsRootPushAction { openPageTitle = $0 })
              .navigationDestination(for: String.self) { title in
                BotSettingsPage(route: BotSettingsRoute.from(title: title), botId: botId, model: model, fixture: fixture)
                  .environment(\.settingsRootPush, nil)
              }
          }
          .environment(\.settingsClose, { dismiss() })
          .hubHeaderStaysOnTop()
        }
      } else {
        NavigationStack {
          Text("This \(Brand.botNoun) was deleted.")
            .foregroundStyle(ADEColor.textSecondary)
            .toolbar {
              ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
        }
      }
    }
    .botDeleteConfirmation(bot: $pendingDelete, store: store, error: $deleteError, onDeleted: onDeleted)
    .onAppear {
      if let initialRoute, openPageTitle == nil { openPageTitle = initialRoute.title }
    }
    .task {
      guard let bot, fixture == nil else { return }
      if model.identity == nil { await model.loadIdentity(bot, sync: syncService) }
      if model.memory == nil { await model.loadMemory(bot, sync: syncService) }
      if model.routines.isEmpty { await model.loadRoutines(bot, sync: syncService) }
    }
  }

  private func home(_ bot: BotSummary) -> some View {
    let view = fixture?.home ?? syncService.botHomeView(bot)
    let tint = bot.look.tintColor
    let statusLabel = view.offline
      ? "\(view.label) · Offline"
      : view.kind == .cloud
        ? (view.resting ? "\(Brand.cloudName) · Resting" : Brand.cloudName)
        : view.kind == .none
          ? "No computer yet"
          : view.label
    return ADESettingsPage(title: "Settings") {
      // Identity summary card
      HStack(spacing: 14) {
        ZStack {
          Circle()
            .fill(RadialGradient(colors: [tint.opacity(0.28), tint.opacity(0)], center: .center, startRadius: 0, endRadius: 36))
            .frame(width: 68, height: 68)
          BotAvatarView(look: bot.look, size: 54, state: .still, offline: view.offline)
        }
        VStack(alignment: .leading, spacing: 3) {
          Text(bot.name)
            .font(.system(.title3, design: .rounded).weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text("\(bot.look.animal.label) · \(bot.look.animal.trait)")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
          HStack(spacing: 5) {
            Image(systemName: view.kind == .cloud ? "cloud.fill" : "desktopcomputer")
              .font(.system(size: 10, weight: .semibold))
            Text(statusLabel)
              .font(.caption2.weight(.semibold))
              .lineLimit(1)
          }
          .foregroundStyle(view.offline ? ADEColor.warning : tint)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background((view.offline ? ADEColor.warning : tint).opacity(0.13), in: Capsule())
          .padding(.top, 2)
        }
        Spacer(minLength: 0)
      }
      .padding(14)
      .background(
        ZStack {
          ADEColor.surfaceBackground
          LinearGradient(colors: [tint.opacity(0.11), tint.opacity(0.02)], startPoint: .topLeading, endPoint: .bottomTrailing)
        }
      )
      .clipShape(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
          .strokeBorder(tint.opacity(0.22), lineWidth: 1)
      )

      // Identity
      VStack(alignment: .leading, spacing: 4) {
        ADESettingsSidebarGroupLabel(text: "Identity")
        ADESettingsRows {
          navRow(.look, value: "\(bot.look.animal.label) · \(CtoPersonality(raw: bot.record.personality ?? model.identity?.personality).title)")
          navRow(.instructions, value: (model.identity?.systemPromptExtension ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Set")
        }
      }

      // Intelligence
      VStack(alignment: .leading, spacing: 4) {
        ADESettingsSidebarGroupLabel(text: "Intelligence")
        ADESettingsRows {
          navRow(.brain, value: brainValue(bot))
          navRow(.memory, value: memoryValue)
          navRow(.routines, value: routinesValue)
        }
      }

      // Workspace
      VStack(alignment: .leading, spacing: 4) {
        ADESettingsSidebarGroupLabel(text: "Workspace")
        ADESettingsRows {
          navRow(.home, symbolOverride: view.kind == .cloud ? "cloud" : "desktopcomputer", value: view.kind == .cloud ? Brand.cloudName : view.label)
          navRow(.project, value: bot.project?.name ?? "None")
          navRow(.notifications, value: bot.muted ? "Muted" : "On")
        }
      }

      // Danger zone
      VStack(alignment: .leading, spacing: 6) {
        ADESettingsRows {
          ADESettingsActionRow(title: "Delete \(bot.name)", symbol: "trash", destructive: true) {
            pendingDelete = bot
          }
        }
        Text("Its chat, memory and routines go for good.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.horizontal, 4)
      }

      if let deleteError {
        ADESettingsNotice(message: deleteError, tone: .crit)
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarLeading) { BotSavedBadge(model: model) }
        .sharedBackgroundVisibility(.hidden)
    }
  }

  private func navRow(_ route: BotSettingsRoute, symbolOverride: String? = nil, value: String?) -> some View {
    ADESettingsPageLink(title: route.title, shape: .sidebar) {
      BotSettingsPage(route: route, botId: botId, model: model, fixture: fixture)
    } label: { selected, pushes in
      ADESettingsSidebarRow(
        title: route.title,
        symbol: symbolOverride ?? route.symbol,
        tint: route.tint,
        value: value,
        selected: selected,
        showsChevron: pushes
      )
    }
    .accessibilityIdentifier("Bot.Settings.\(route.title)")
  }

  private func brainValue(_ bot: BotSummary) -> String? {
    let id = bot.brain?.modelId ?? model.identity?.modelPreferences?.modelId ?? model.identity?.modelPreferences?.model
    guard let id, !id.isEmpty else { return nil }
    return workKnownModelDisplayName(id) ?? prettyWorkChatModelName(id)
  }

  private var memoryValue: String? {
    guard let mem = model.memory else { return nil }
    let notes = mem.noteLines.count
    let skills = mem.skills?.count ?? 0
    if notes == 0 && skills == 0 { return nil }
    if skills > 0 && notes > 0 { return "\(notes) notes · \(skills) skills" }
    if skills > 0 { return "\(skills) \(skills == 1 ? "skill" : "skills")" }
    return "\(notes) \(notes == 1 ? "note" : "notes")"
  }

  private var routinesValue: String? {
    let active = model.routines.filter { ctoRoutineIsPending($0) && !ctoRoutineRowPaused($0) }.count
    return active == 0 ? nil : "\(active) on"
  }
}

/// "Saved" for a moment after each write.
struct BotSavedBadge: View {
  @ObservedObject var model: BotPageModel
  @State private var showing = false
  @State private var tick = 0

  var body: some View {
    Text("Saved")
      .font(.footnote.weight(.medium))
      .foregroundStyle(ADEColor.textMuted)
      .opacity(showing ? 1 : 0)
      .animation(.easeOut(duration: 0.2), value: showing)
      .onChange(of: model.savedTick) { _, next in
        tick = next
        showing = true
      }
      .task(id: tick) {
        guard tick > 0 else { return }
        try? await Task.sleep(nanoseconds: 1_400_000_000)
        if !Task.isCancelled { showing = false }
      }
      .accessibilityHidden(!showing)
  }
}

/// One settings page.
struct BotSettingsPage: View {
  let route: BotSettingsRoute
  let botId: String
  @ObservedObject var model: BotPageModel
  var fixture: BotScreenFixture? = nil

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var store = BotsStore.shared

  private var bot: BotSummary? { fixture?.bot ?? store.bot(botId) }

  var body: some View {
    Group {
      if let bot {
        let view = fixture?.home ?? syncService.botHomeView(bot)
        switch route {
        case .look: BotLookPage(bot: bot, model: model)
        case .brain: BotBrainPage(bot: bot, home: view, model: model)
        case .memory: BotMemoryPage(bot: bot, home: view, model: model)
        case .routines: BotRoutinesPage(bot: bot, home: view, model: model)
        case .instructions: BotInstructionsPage(bot: bot, home: view, model: model)
        case .home:
          #if DEBUG
          BotMovePage(bot: bot, model: model, fixtureHomes: fixture == nil ? nil : BotsPreviewData.homeChoices)
          #else
          BotMovePage(bot: bot, model: model)
          #endif
        case .project: BotProjectPage(bot: bot, model: model)
        case .notifications: BotNotificationsPage(bot: bot, model: model)
        }
      } else {
        Text("This \(Brand.botNoun) was deleted.").foregroundStyle(ADEColor.textSecondary)
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) { BotSavedBadge(model: model) }
        .sharedBackgroundVisibility(.hidden)
    }
  }
}

/// The one sentence a page shows for what lives on a home that can't answer.
@MainActor
private func botHomePartsLine(_ bot: BotSummary, home: BotHomeView) -> String? {
  if home.offline { return "These live on \(home.label). They open once that computer is back." }
  if home.kind == .none { return "Choose where \(bot.name) lives first." }
  if home.resting && home.fleetKey == nil { return "These open once its \(Brand.cloudName) computer starts, with its first message." }
  return nil
}

/// A resting cloud home's parts: one tap wakes it (a call wakes it).
private struct BotWakeLine: View {
  let bot: BotSummary
  let onAwake: () async -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var waking = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("These live on its \(Brand.cloudName) computer, which is resting.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Button {
        Task { @MainActor in
          waking = true
          error = nil
          defer { waking = false }
          do {
            _ = try await syncPublishes.service.botsCall(bot, method: "getState")
            await onAwake()
          } catch let failure {
            error = failure.localizedDescription
          }
        }
      } label: {
        HStack(spacing: 6) {
          if waking { ProgressView().controlSize(.small) }
          Text(waking ? "Waking…" : "Wake to change")
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(waking)
      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: nil)
  }
}

// MARK: - Look

struct BotLookPage: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = BotsStore.shared
  @State private var nameDraft = ""
  @State private var look: BotLook
  @State private var personality: CtoPersonality
  @State private var lookSave: Task<Void, Never>?
  @State private var error: String?

  init(bot: BotSummary, model: BotPageModel) {
    self.bot = bot
    self.model = model
    _look = State(initialValue: bot.look)
    _personality = State(initialValue: CtoPersonality(raw: bot.record.personality ?? model.identity?.personality))
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.look.title, subtitle: BotSettingsRoute.look.subtitle) {
      ADESettingsSection("Appearance", hint: "Name, animal face and tint") {
        VStack(spacing: 0) {
          BotLookEditor(
            look: Binding(get: { look }, set: { next in
              look = next
              saveLookSoon(next)
            }),
            name: $nameDraft,
            namePlaceholder: bot.name,
            onNameCommit: { Task { await save(name: nameDraft) } }
          )
          .padding(.horizontal, 14)
          .padding(.vertical, 16)
        }
        .adeKitCard(padding: nil)
      }

      ADESettingsSection("Personality", hint: "How \(bot.name) talks") {
        ADESettingsRows {
          ForEach(CtoPersonality.allCases) { option in
            let selected = personality == option
            Button {
              guard !selected else { return }
              ADEHaptics.light()
              personality = option
              Task { await save(personality: option) }
            } label: {
              HStack(alignment: .top, spacing: 12) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                  .font(.system(size: 18))
                  .foregroundStyle(selected ? look.tintColor : ADEColor.textMuted)
                  .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                  Text(option.title)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(ADEColor.textPrimary)
                  Text("“\(option.example)”")
                    .font(.system(size: 12.5))
                    .foregroundStyle(ADEColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
              }
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 12)
              .contentShape(Rectangle())
            }
            .buttonStyle(ADEKitRowButtonStyle())
            .accessibilityLabel("\(option.title). \(option.example)")
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .onAppear {
      nameDraft = bot.name
      personality = CtoPersonality(raw: bot.record.personality ?? model.identity?.personality)
    }
    .onDisappear {
      guard lookSave != nil else { return }
      lookSave?.cancel()
      lookSave = nil
      let final = look
      Task { await save(look: final) }
    }
  }

  /// One write once the person stops picking, not one per tap.
  private func saveLookSoon(_ next: BotLook) {
    lookSave?.cancel()
    lookSave = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 900_000_000)
      guard !Task.isCancelled else { return }
      lookSave = nil
      await save(look: next)
    }
  }

  @MainActor
  private func save(name: String? = nil, look newLook: BotLook? = nil, personality newPersonality: CtoPersonality? = nil) async {
    guard !model.isFixture, var record = store.bot(bot.id)?.record else { return }
    var changed = false
    if let name {
      if let clean = BotRegistry.normalizeName(name), clean != record.name {
        record.name = clean
        changed = true
      }
    }
    if let newLook, newLook != record.look {
      record.look = newLook
      changed = true
    }
    if let newPersonality, newPersonality.rawValue != record.personality {
      record.personality = newPersonality.rawValue
      changed = true
    }
    guard changed else { return }
    do {
      try await store.write(BotRegistryWrite(part: .bot, botId: bot.id, value: record.json))
      // Mirror name/personality onto the live home identity when reachable.
      if syncPublishes.service.botHomeView(bot).live {
        var patch = CtoIdentityPatch()
        if let name, let clean = BotRegistry.normalizeName(name) { patch.name = clean }
        if let newPersonality { patch.personality = newPersonality.rawValue }
        if patch.name != nil || patch.personality != nil {
          try? await model.updateIdentity(patch, bot: bot, sync: syncPublishes.service)
        }
      }
      error = nil
      model.noteSaved()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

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

            ADESettingsRow(
              title: "Reach my other machines",
              hint: "Their permissions still apply",
              symbol: "network",
              tint: .blue
            ) {
              Toggle("", isOn: Binding(
                get: { model.identity?.crossMachineEnabled != false },
                set: { next in Task { await setCrossMachine(next) } }
              ))
              .labelsHidden()
              .disabled(model.identity == nil || model.isFixture)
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

  @MainActor
  private func setCrossMachine(_ enabled: Bool) async {
    error = nil
    var patch = CtoIdentityPatch()
    patch.crossMachineEnabled = enabled
    do {
      try await model.updateIdentity(patch, bot: bot, sync: syncService)
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

// MARK: - Memory (Rules, Skills, Notes, About you, Open work, Archive)

struct BotMemoryPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var editingNotes: BotNotesFile?
  @State private var editingSkill: CtoSkillEditorTarget?
  @State private var addingSkill = false
  @State private var newSkillDraft = ""
  @State private var skillBusy = false
  @State private var deletingSkill: CtoSkillSummary?
  @State private var addingOpenWork = false
  @State private var newOpenWorkDraft = ""
  @State private var openWorkBusy = false
  @State private var actionError: String?

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.memory.title, subtitle: BotSettingsRoute.memory.subtitle) {
      if let line = botHomePartsLine(bot, home: home) {
        ADESettingsNotice(message: line, tone: .neutral)
      } else if home.resting {
        BotWakeLine(bot: bot) { await model.loadMemory(bot, sync: syncService) }
      } else if model.memory == nil, let readError = model.errors["memory"] {
        BotReadFailedLine(what: "memory", error: readError) { await model.loadMemory(bot, sync: syncService) }
      } else if let memory = model.memory {
        // Rules
        if memory.rules != nil || memory.rulesHash != nil {
          notesSection(.rules, memory: memory, hint: "Followed every turn")
        }

        // Skills
        if memory.skills != nil {
          skillsSection(memory.skills ?? [])
        }

        // Notes (Project notes)
        notesSection(.project, memory: memory, hint: "One note per line")

        // About you
        notesSection(.user, memory: memory, hint: "Shared by your scouts here")

        // Open work
        openWorkSection(memory.openWork ?? [])

        // Archive
        BotArchiveSection(bot: bot, model: model)

        if let error = actionError ?? model.errors["memory"] {
          ADESettingsNotice(message: error, tone: .crit)
        }
      } else {
        HStack(spacing: 10) {
          ProgressView().controlSize(.small)
          Text("Loading memory…").font(.subheadline).foregroundStyle(ADEColor.textSecondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .adeKitCard(padding: nil)
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task { await model.loadMemory(bot, sync: syncService) }
    .sheet(item: $editingNotes) { file in
      BotNotesEditor(bot: bot, file: file, model: model)
        .environmentObject(syncService)
    }
    .sheet(item: $editingSkill) { target in
      BotSkillEditorSheet(bot: bot, name: target.name, model: model)
        .environmentObject(syncService)
    }
    .confirmationDialog(
      "Delete this skill?",
      isPresented: Binding(get: { deletingSkill != nil }, set: { if !$0 { deletingSkill = nil } }),
      titleVisibility: .visible,
      presenting: deletingSkill
    ) { skill in
      Button("Delete \(skill.name)", role: .destructive) {
        Task { await removeSkill(skill.name) }
      }
    } message: { _ in
      Text("\(bot.name) stops using it at once.")
    }
  }

  private func notesSection(_ file: BotNotesFile, memory: CtoMemory, hint: String) -> some View {
    let text = file.text(in: memory)
    let used = text.utf8.count
    let limit = file.limit(in: memory)
    return ADESettingsSection(file.title, hint: hint) {
      Button("Edit") { editingNotes = file }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
    } content: {
      VStack(alignment: .leading, spacing: 10) {
        Text(text.isEmpty ? file.empty : text)
          .font(.system(size: 13.5))
          .foregroundStyle(text.isEmpty ? ADEColor.textMuted : ADEColor.textPrimary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .lineLimit(8)
        BotByteMeter(used: used, limit: limit)
      }
      .padding(14)
      .adeKitCard(padding: nil)
    }
  }

  private func skillsSection(_ skills: [CtoSkillSummary]) -> some View {
    ADESettingsSection("Skills", hint: "One how-to per kind of task") {
      if !model.isFixture && skills.count < ctoSkillsMax {
        Button(addingSkill ? "Cancel" : "Add") {
          addingSkill.toggle()
          if !addingSkill { newSkillDraft = "" }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
      }
    } content: {
      ADESettingsRows {
        if addingSkill {
          HStack(spacing: 10) {
            TextField("Skill name, e.g. release-desktop", text: $newSkillDraft)
              .font(.system(size: 15))
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .submitLabel(.done)
              .disabled(skillBusy)
              .onSubmit { Task { await createSkill(existing: skills) } }
            Button(skillBusy ? "Adding…" : "Create") {
              Task { await createSkill(existing: skills) }
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(skillBusy || ctoSkillSlug(newSkillDraft).isEmpty)
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 10)
        }
        if skills.isEmpty && !addingSkill {
          Text("No skills yet. Tap Add or teach \(bot.name) a repeatable task.")
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textMuted)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
          ForEach(skills) { skill in
            HStack(spacing: 10) {
              Button {
                editingSkill = CtoSkillEditorTarget(name: skill.name)
              } label: {
                HStack(spacing: 12) {
                  ADESettingsIconTile(symbol: "book.closed", tint: .amber, size: 28)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(skill.name)
                      .font(.system(size: 15, weight: .medium))
                      .foregroundStyle(ADEColor.textPrimary)
                      .lineLimit(1)
                    if !skill.description.isEmpty {
                      Text(skill.description)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ADEColor.textSecondary)
                        .lineLimit(2)
                    }
                  }
                  Spacer(minLength: 6)
                  ADESettingsChevron()
                }
                .padding(.vertical, 10)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              if !model.isFixture {
                Button {
                  deletingSkill = skill
                } label: {
                  Image(systemName: "trash")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ADEColor.textMuted)
                    .frame(width: 32, height: 40)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Delete skill \(skill.name)")
              }
            }
            .padding(.horizontal, ADEKit.inset)
          }
        }
      }
    }
  }

  private func openWorkSection(_ items: [CtoOpenWorkItem]) -> some View {
    ADESettingsSection("Open work") {
      if !model.isFixture {
        Button(addingOpenWork ? "Cancel" : "Add") {
          addingOpenWork.toggle()
          if !addingOpenWork { newOpenWorkDraft = "" }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
      }
    } content: {
      ADESettingsRows {
        if addingOpenWork {
          HStack(spacing: 10) {
            TextField("Track an item…", text: $newOpenWorkDraft)
              .font(.system(size: 15))
              .submitLabel(.done)
              .disabled(openWorkBusy)
              .onSubmit { Task { await addOpenWorkItem() } }
            Button(openWorkBusy ? "Saving…" : "Add") {
              Task { await addOpenWorkItem() }
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(openWorkBusy || newOpenWorkDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 10)
        }
        if items.isEmpty && !addingOpenWork {
          Text("Nothing open")
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textMuted)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
          ForEach(items) { item in
            HStack(alignment: .top, spacing: 10) {
              Button {
                Task { await toggleOpenWork(item) }
              } label: {
                Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 18))
                  .foregroundStyle(item.isDone ? ADEColor.success : ADEColor.textMuted)
                  .frame(width: 26, height: 26)
              }
              .buttonStyle(.plain)
              .disabled(openWorkBusy || model.isFixture)
              VStack(alignment: .leading, spacing: 2) {
                Text(item.displayTitle)
                  .font(.system(size: 14.5))
                  .foregroundStyle(item.isDone ? ADEColor.textMuted : ADEColor.textPrimary)
                  .strikethrough(item.isDone)
                  .fixedSize(horizontal: false, vertical: true)
                if let detail = item.detail, !detail.isEmpty {
                  Text(detail)
                    .font(.system(size: 12))
                    .foregroundStyle(ADEColor.textSecondary)
                    .lineLimit(2)
                }
              }
              Spacer(minLength: 6)
              if !model.isFixture {
                Button {
                  Task { await removeOpenWork(item) }
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ADEColor.textMuted)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(openWorkBusy)
                .accessibilityLabel("Remove \(item.displayTitle)")
              }
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 10)
          }
        }
      }
    }
  }

  @MainActor
  private func createSkill(existing: [CtoSkillSummary]) async {
    let name = ctoSkillSlug(newSkillDraft)
    guard !name.isEmpty, !skillBusy else { return }
    if existing.contains(where: { $0.name == name }) {
      addingSkill = false
      newSkillDraft = ""
      editingSkill = CtoSkillEditorTarget(name: name)
      return
    }
    skillBusy = true
    actionError = nil
    defer { skillBusy = false }
    do {
      _ = try await model.writeSkill(name, text: ctoNewSkillText(name), baseHash: nil, bot: bot, sync: syncService)
      addingSkill = false
      newSkillDraft = ""
      editingSkill = CtoSkillEditorTarget(name: name)
    } catch let failure {
      actionError = failure.localizedDescription
    }
  }

  @MainActor
  private func removeSkill(_ name: String) async {
    actionError = nil
    do {
      try await model.deleteSkill(name, bot: bot, sync: syncService)
    } catch let failure {
      actionError = failure.localizedDescription
    }
  }

  @MainActor
  private func addOpenWorkItem() async {
    let text = newOpenWorkDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !openWorkBusy else { return }
    openWorkBusy = true
    actionError = nil
    defer { openWorkBusy = false }
    do {
      try await model.updateOpenWork(op: "add", text: text, bot: bot, sync: syncService)
      addingOpenWork = false
      newOpenWorkDraft = ""
    } catch let failure {
      actionError = failure.localizedDescription
    }
  }

  @MainActor
  private func toggleOpenWork(_ item: CtoOpenWorkItem) async {
    openWorkBusy = true
    actionError = nil
    defer { openWorkBusy = false }
    do {
      try await model.updateOpenWork(op: item.isDone ? "reopen" : "complete", id: item.id, bot: bot, sync: syncService)
    } catch let failure {
      actionError = failure.localizedDescription
    }
  }

  @MainActor
  private func removeOpenWork(_ item: CtoOpenWorkItem) async {
    openWorkBusy = true
    actionError = nil
    defer { openWorkBusy = false }
    do {
      try await model.updateOpenWork(op: "remove", id: item.id, bot: bot, sync: syncService)
    } catch let failure {
      actionError = failure.localizedDescription
    }
  }
}

private struct BotByteMeter: View {
  let used: Int
  let limit: Int

  private var ratio: Double { limit > 0 ? min(1, Double(used) / Double(limit)) : 0 }
  private var tint: Color {
    if used > limit { return ADEColor.danger }
    let pctLeft = limit > 0 ? Double(max(0, limit - used)) / Double(limit) * 100 : 0
    if pctLeft <= 5 { return ADEColor.danger }
    if pctLeft <= 20 { return ADEColor.warning }
    return ADEColor.accent
  }

  var body: some View {
    HStack(spacing: 10) {
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(ADEKit.track)
          Capsule().fill(tint).frame(width: max(used > 0 ? 4 : 0, geo.size.width * ratio))
        }
      }
      .frame(height: 5)
      Text("\(used.formatted()) of \(limit.formatted()) bytes")
        .font(.caption.monospacedDigit())
        .foregroundStyle(used > limit ? ADEColor.danger : ADEColor.textMuted)
        .lineLimit(1)
    }
  }
}

private struct BotArchiveSection: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var query = ""
  @State private var filter: CtoStore.ArchiveFilter = .all
  @State private var page: CtoArchivePage?
  @State private var loading = false
  @State private var loadingMore = false
  @State private var recallingId: Int?
  @State private var error: String?

  var body: some View {
    ADESettingsSection("Archive", hint: "What left the notes, facts from past turns, and story versions") {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textMuted)
          TextField("Search the archive", text: $query)
            .font(.system(size: 14.5))
            .submitLabel(.search)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 38)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(CtoStore.ArchiveFilter.allCases) { entry in
              let selected = filter == entry
              let count = filterCount(entry)
              Button {
                filter = entry
              } label: {
                HStack(spacing: 4) {
                  Text(entry.label)
                  if count > 0 {
                    Text("\(count)").monospacedDigit().opacity(0.75)
                  }
                }
                .font(.footnote.weight(selected ? .semibold : .regular))
                .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
                .padding(.horizontal, 11)
                .frame(minHeight: 30)
                .background(selected ? ADEColor.accent.opacity(0.18) : ADEKit.track, in: Capsule())
              }
              .buttonStyle(.plain)
            }
          }
        }

        if let error {
          ADESettingsNotice(message: error, tone: .crit)
        } else if loading && page == nil {
          Text("Loading archive…").font(.footnote).foregroundStyle(ADEColor.textMuted).padding(.vertical, 6)
        } else if let page {
          if !page.available {
            Text("No archive on this machine.").font(.footnote).foregroundStyle(ADEColor.textMuted).padding(.vertical, 4)
          } else if page.entries.isEmpty {
            Text(query.isEmpty ? "Nothing archived yet." : "No matches.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textMuted)
              .padding(.vertical, 4)
          } else {
            ADESettingsRows {
              ForEach(page.entries) { entry in
                HStack(alignment: .top, spacing: 10) {
                  VStack(alignment: .leading, spacing: 3) {
                    Text(entry.kindLabel.uppercased())
                      .font(.caption2.weight(.semibold))
                      .foregroundStyle(entry.kind == "decision" ? ADEColor.accent : ADEColor.textMuted)
                    Text(entry.text)
                      .font(.system(size: 13.5))
                      .foregroundStyle(ADEColor.textPrimary)
                      .lineLimit(4)
                      .fixedSize(horizontal: false, vertical: true)
                    let meta = [entry.sourceLine, ctoArchiveDate(entry.sourceAt ?? entry.archivedAt)]
                      .filter { !$0.isEmpty }
                      .joined(separator: " · ")
                    if !meta.isEmpty {
                      Text(meta).font(.caption).foregroundStyle(ADEColor.textMuted).lineLimit(1)
                    }
                  }
                  Spacer(minLength: 6)
                  if !entry.isStory && !model.isFixture {
                    Button {
                      Task { await recall(entry) }
                    } label: {
                      Image(systemName: "pin")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(ADEColor.accent)
                        .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .disabled(recallingId == entry.id)
                    .accessibilityLabel("Pin to notes")
                  }
                }
                .padding(.horizontal, ADEKit.inset)
                .padding(.vertical, 10)
              }
            }
            if let nextBefore = page.nextBefore {
              Button(loadingMore ? "Loading…" : "Show older") {
                Task { await load(before: nextBefore) }
              }
              .font(.subheadline.weight(.medium))
              .foregroundStyle(ADEColor.accent)
              .disabled(loadingMore)
            }
          }
        }
      }
    }
    .task(id: "\(bot.id)|\(filter.rawValue)|\(query)|\(model.memory?.memoryHash ?? "")") {
      guard !model.isFixture else { return }
      if !query.isEmpty { try? await Task.sleep(nanoseconds: 250_000_000) }
      guard !Task.isCancelled else { return }
      await load(before: nil)
    }
  }

  private func filterCount(_ entry: CtoStore.ArchiveFilter) -> Int {
    guard let counts = page?.counts else { return 0 }
    let kinds = entry.kinds.isEmpty ? Array(counts.keys) : entry.kinds
    return kinds.reduce(0) { $0 + (counts[$1] ?? 0) }
  }

  @MainActor
  private func load(before: Int?) async {
    if before != nil { loadingMore = true } else { loading = true }
    error = nil
    defer {
      loading = false
      loadingMore = false
    }
    do {
      let next = try await model.searchArchive(query: query, kinds: filter.kinds, before: before, bot: bot, sync: syncPublishes.service)
      if before != nil, var existing = page {
        existing.entries.append(contentsOf: next.entries)
        existing.nextBefore = next.nextBefore
        page = existing
      } else {
        page = next
      }
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func recall(_ entry: CtoArchiveEntry) async {
    recallingId = entry.id
    error = nil
    defer { recallingId = nil }
    do {
      try await model.recallArchived(entry, bot: bot, sync: syncPublishes.service)
      ADEHaptics.success()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

enum BotNotesFile: String, CaseIterable, Identifiable {
  case project, user, rules
  var id: String { rawValue }
  var title: String {
    switch self {
    case .project: return "Notes"
    case .user: return "About you"
    case .rules: return "Rules"
    }
  }
  var empty: String {
    switch self {
    case .project: return "No notes yet"
    case .user: return "Nothing about you yet"
    case .rules: return "No rules yet"
    }
  }
  func text(in memory: CtoMemory?) -> String {
    switch self {
    case .project: return memory?.memory ?? ""
    case .user: return memory?.userNotes ?? ""
    case .rules: return memory?.rules ?? ""
    }
  }
  func hash(in memory: CtoMemory?) -> String? {
    switch self {
    case .project: return memory?.memoryHash
    case .user: return memory?.userNotesHash
    case .rules: return memory?.rulesHash
    }
  }
  func limit(in memory: CtoMemory?) -> Int {
    switch self {
    case .project: return memory?.memoryLimitBytes ?? 4096
    case .user: return memory?.userNotesLimitBytes ?? 2048
    case .rules: return memory?.rulesLimitBytes ?? ctoRulesMaxBytes
    }
  }
}

private struct BotNotesEditor: View {
  let bot: BotSummary
  let file: BotNotesFile
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @State private var draft = ""
  @State private var saving = false
  @State private var error: String?

  private var limit: Int { file.limit(in: model.memory) }
  private var used: Int { draft.utf8.count }
  private var overflowAllowed: Bool { file == .project && model.memory?.notesOverflowArchives == true }
  private var blocked: Bool { used > limit && !overflowAllowed }

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 10) {
        TextEditor(text: $draft)
          .font(.body)
          .scrollContentBackground(.hidden)
          .padding(10)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        BotByteMeter(used: used, limit: limit)
        if used > limit && overflowAllowed {
          Text("Oldest notes will move to the archive automatically.")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
        if let error {
          ADESettingsNotice(message: error, tone: .crit)
        }
      }
      .padding(16)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(file.title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .topBarTrailing) {
          if saving { ProgressView() } else {
            Button("Save") { Task { await save() } }
              .fontWeight(.semibold)
              .disabled(blocked)
          }
        }
      }
      .onAppear { draft = file.text(in: model.memory) }
    }
  }

  @MainActor
  private func save() async {
    saving = true
    error = nil
    defer { saving = false }
    do {
      try await model.updateNotes(scope: file.rawValue, text: draft, baseHash: file.hash(in: model.memory), bot: bot, sync: syncPublishes.service)
      dismiss()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

private struct BotSkillEditorSheet: View {
  let bot: BotSummary
  let name: String
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @State private var draft = ""
  @State private var baseHash: String?
  @State private var loading = true
  @State private var saving = false
  @State private var error: String?

  private var used: Int { draft.utf8.count }

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 10) {
        if loading {
          ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          TextEditor(text: $draft)
            .font(.callout.monospaced())
            .scrollContentBackground(.hidden)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .padding(10)
            .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          BotByteMeter(used: used, limit: ctoSkillMaxBytes)
        }
        if let error {
          ADESettingsNotice(message: error, tone: .crit)
        }
      }
      .padding(16)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(name)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) { Button("Close") { dismiss() } }
        ToolbarItem(placement: .topBarTrailing) {
          if saving { ProgressView() } else {
            Button("Save") { Task { await save() } }
              .fontWeight(.semibold)
              .disabled(loading || used > ctoSkillMaxBytes || model.isFixture)
          }
        }
      }
      .task { await load() }
    }
  }

  @MainActor
  private func load() async {
    loading = true
    error = nil
    defer { loading = false }
    do {
      let file = try await model.readSkill(name, bot: bot, sync: syncPublishes.service)
      draft = file.text
      baseHash = file.hash
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func save() async {
    saving = true
    error = nil
    defer { saving = false }
    do {
      let write = try await model.writeSkill(name, text: draft, baseHash: baseHash, bot: bot, sync: syncPublishes.service)
      if let skill = write.skill {
        draft = skill.text
        baseHash = skill.hash
      }
      dismiss()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

// MARK: - Routines

struct BotRoutinesPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var expandedIds: Set<String> = []
  @State private var busyId: String?
  @State private var runningIds: Set<String> = []
  @State private var pendingCancel: AgentChatScheduledWorkItem?
  @State private var error: String?

  private var upcoming: [AgentChatScheduledWorkItem] {
    model.routines.filter { ctoRoutineIsPending($0) }
  }

  private var finished: [AgentChatScheduledWorkItem] {
    Array(
      model.routines
        .filter { !ctoRoutineIsPending($0) && $0.status != "cancelled" }
        .prefix(8)
    )
  }

  private var chatPaused: Bool {
    upcoming.contains { $0.status == "paused" && !ctoRoutineRowPaused($0) }
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.routines.title, subtitle: BotSettingsRoute.routines.subtitle) {
      if let line = botHomePartsLine(bot, home: home) {
        ADESettingsNotice(message: line, tone: .neutral)
      } else if home.resting {
        BotWakeLine(bot: bot) { await model.loadRoutines(bot, sync: syncService) }
      } else if model.routines.isEmpty, let readError = model.errors["routines"] {
        BotReadFailedLine(what: "routines", error: readError) { await model.loadRoutines(bot, sync: syncService) }
      } else {
        if chatPaused {
          ADESettingsNotice(
            message: "All routines for \(bot.name) are currently paused.",
            tone: .warn,
            actionTitle: "Resume all",
            action: { Task { await resumeAll() } }
          )
        }

        ADESettingsSection("Scheduled routines", hint: "Ask \(bot.name) in chat to add one") {
          if upcoming.isEmpty {
            Text(model.loading.contains("routines") ? "Loading…" : "Nothing scheduled yet.")
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textMuted)
              .padding(14)
              .frame(maxWidth: .infinity, alignment: .leading)
              .adeKitCard(padding: nil)
          } else {
            ADESettingsRows {
              ForEach(upcoming) { item in
                routineRow(item, pending: true)
              }
            }
          }
        }

        if !finished.isEmpty {
          ADESettingsSection("Recently ran") {
            ADESettingsRows {
              ForEach(finished) { item in
                routineRow(item, pending: false)
              }
            }
          }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .refreshable { await model.loadRoutines(bot, sync: syncService) }
    .task { await model.loadRoutines(bot, sync: syncService) }
    .confirmationDialog(
      pendingCancel.map { "Cancel \"\(ctoRoutineTitle($0))\"?" } ?? "Cancel routine?",
      isPresented: Binding(get: { pendingCancel != nil }, set: { if !$0 { pendingCancel = nil } }),
      titleVisibility: .visible,
      presenting: pendingCancel
    ) { item in
      Button("Cancel routine", role: .destructive) {
        Task { await cancel(item) }
      }
    } message: { _ in
      Text("It won't run again.")
    }
  }

  private func routineRow(_ item: AgentChatScheduledWorkItem, pending: Bool) -> some View {
    let now = Date()
    let title = ctoRoutineTitle(item)
    let paused = ctoRoutineRowPaused(item)
    let running = runningIds.contains(item.id) || (item.status == "fired" && item.kind == "cron")
    let hasCheck = !(item.check ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let symbol = hasCheck ? "binoculars" : (item.kind == "wakeup" ? "alarm" : "arrow.triangle.2.circlepath")
    let tint: ADESettingsTint = (hasCheck && item.checkFailing == true) ? .red : (paused || !pending ? .slate : .green)
    let expanded = expandedIds.contains(item.id)
    let schedule = ctoRoutineScheduleLine(item, now: now, compact: false)
    let note = ctoRoutineNote(item, now: now, running: running)
    let canRunNow = (item.source == nil || item.source?.isEmpty == true) && item.cancellable != false

    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 12) {
        ADESettingsIconTile(symbol: symbol, tint: tint, size: 30)
        Button {
          if expanded { expandedIds.remove(item.id) } else { expandedIds.insert(item.id) }
        } label: {
          VStack(alignment: .leading, spacing: 2) {
            Text(title)
              .font(.system(size: 14.5, weight: .medium))
              .foregroundStyle(paused && pending ? ADEColor.textSecondary : ADEColor.textPrimary)
              .lineLimit(expanded ? nil : 2)
            Text(schedule)
              .font(.system(size: 12).monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
            if let note {
              Text(note.text)
                .font(.system(size: 12))
                .foregroundStyle(note.tone == .danger ? ADEColor.danger : (note.tone == .accent ? ADEColor.accent : ADEColor.textSecondary))
                .lineLimit(expanded ? nil : 1)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if pending {
          Toggle("", isOn: Binding(
            get: { !paused },
            set: { on in Task { await setPaused(item, paused: !on) } }
          ))
          .labelsHidden()
          .disabled(busyId == item.id || model.isFixture)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)

      if expanded {
        VStack(alignment: .leading, spacing: 10) {
          let prompt = item.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
          if !prompt.isEmpty {
            Text(prompt)
              .font(.system(size: 13))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let check = item.check?.trimmingCharacters(in: .whitespacesAndNewlines), !check.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
              Text("WAKES WHEN THIS CHANGES")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(ADEColor.textMuted)
              Text(check)
                .font(.caption.monospaced())
                .foregroundStyle(ADEColor.textPrimary)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          }
          if let lastRan = ctoRoutineLastRan(item, now: now) {
            Text("Last ran \(lastRan)")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
          if pending && !model.isFixture {
            HStack(spacing: 10) {
              if canRunNow {
                Button {
                  Task { await runNow(item) }
                } label: {
                  Label("Run now", systemImage: "bolt.fill")
                }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(busyId == item.id)
              }
              if item.cancellable != false {
                Button(role: .destructive) {
                  pendingCancel = item
                } label: {
                  Label("Cancel", systemImage: "trash")
                    .font(.footnote.weight(.medium))
                }
                .disabled(busyId == item.id)
              }
            }
            .padding(.top, 2)
          }
        }
        .padding(.leading, ADEKit.inset + 42)
        .padding(.trailing, ADEKit.inset)
        .padding(.bottom, 12)
      }
    }
  }

  @MainActor
  private func setPaused(_ item: AgentChatScheduledWorkItem, paused: Bool) async {
    busyId = item.id
    error = nil
    defer { busyId = nil }
    do {
      try await model.setRoutinePaused(item, paused: paused, bot: bot, sync: syncService)
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func resumeAll() async {
    error = nil
    do {
      try await model.resumeAllRoutines(bot: bot, sync: syncService)
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func runNow(_ item: AgentChatScheduledWorkItem) async {
    busyId = item.id
    runningIds.insert(item.id)
    error = nil
    defer {
      busyId = nil
      runningIds.remove(item.id)
    }
    do {
      let res = try await model.runRoutineNow(item, bot: bot, sync: syncService)
      if res.fired == false {
        error = res.reason ?? "The routine didn't run."
      } else {
        ADEHaptics.success()
      }
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func cancel(_ item: AgentChatScheduledWorkItem) async {
    busyId = item.id
    error = nil
    defer { busyId = nil }
    do {
      try await model.cancelRoutine(item, bot: bot, sync: syncService)
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

// MARK: - Instructions

struct BotInstructionsPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var draft = ""
  @State private var hydrated = false
  @State private var dirty = false
  @State private var error: String?
  @State private var promptExpanded = false
  @State private var promptPreview: CtoSystemPromptPreview?
  @State private var promptLoading = false
  @State private var promptError: String?
  @State private var copiedPrompt = false

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.instructions.title, subtitle: BotSettingsRoute.instructions.subtitle) {
      if let line = botHomePartsLine(bot, home: home) {
        ADESettingsNotice(message: line, tone: .neutral)
      } else if home.resting {
        BotWakeLine(bot: bot) { await hydrate(force: true) }
      } else {
        ADESettingsSection("Standing instructions", hint: "Read on every turn") {
          ZStack(alignment: .topLeading) {
            if draft.isEmpty {
              Text("Post a summary in the chat every Friday.")
                .font(.body)
                .foregroundStyle(ADEColor.textMuted.opacity(0.7))
                .padding(.horizontal, 14)
                .padding(.vertical, 16)
                .allowsHitTesting(false)
            }
            TextEditor(text: $draft)
              .font(.body)
              .scrollContentBackground(.hidden)
              .padding(8)
              .frame(minHeight: 220)
              .accessibilityLabel("Standing instructions")
          }
          .adeKitCard(padding: nil)
          .disabled(model.identity == nil)
        }

        if home.live && !model.isFixture {
          ADESettingsSection("Full prompt", hint: "\(Brand.name)'s rules, these instructions, notes and live state") {
            VStack(alignment: .leading, spacing: 0) {
              Button {
                promptExpanded.toggle()
                if promptExpanded && promptPreview == nil && !promptLoading {
                  Task { await loadPromptPreview() }
                }
              } label: {
                HStack {
                  Text(promptExpanded ? "Hide full prompt" : "Show full prompt")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(ADEColor.textPrimary)
                  Spacer()
                  Image(systemName: promptExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ADEColor.textMuted)
                }
                .padding(.horizontal, ADEKit.inset)
                .frame(minHeight: 48)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              if promptExpanded {
                ADESettingsHairline()
                VStack(alignment: .leading, spacing: 12) {
                  if promptLoading {
                    HStack(spacing: 8) {
                      ProgressView().controlSize(.small)
                      Text("Loading prompt…").font(.footnote).foregroundStyle(ADEColor.textMuted)
                    }
                  } else if let promptError {
                    ADESettingsNotice(message: promptError, tone: .crit)
                  } else if let preview = promptPreview {
                    HStack {
                      Text("About \((preview.tokenEstimate ?? 0).formatted()) tokens")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ADEColor.textMuted)
                      Spacer()
                      Button(copiedPrompt ? "Copied" : "Copy prompt") {
                        UIPasteboard.general.string = preview.prompt
                        copiedPrompt = true
                        ADEHaptics.light()
                      }
                      .font(.footnote.weight(.semibold))
                      .foregroundStyle(ADEColor.accent)
                    }
                    if let sections = preview.sections, !sections.isEmpty {
                      ForEach(sections) { section in
                        VStack(alignment: .leading, spacing: 4) {
                          Text(section.title)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ADEColor.textPrimary)
                          Text(section.content)
                            .font(.caption.monospaced())
                            .foregroundStyle(ADEColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                      }
                    } else {
                      Text(preview.prompt)
                        .font(.caption.monospaced())
                        .foregroundStyle(ADEColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                  }
                }
                .padding(14)
              }
            }
            .adeKitCard(padding: nil)
          }
        }

        if let error {
          ADESettingsNotice(message: error, tone: .crit)
        }
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task { await hydrate(force: false) }
    .onChange(of: draft) { _, next in
      if hydrated, next != (model.identity?.systemPromptExtension ?? "") { dirty = true }
    }
    .task(id: draft) {
      guard dirty else { return }
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      guard !Task.isCancelled else { return }
      await save()
    }
    .onDisappear {
      guard dirty else { return }
      Task { await save() }
    }
  }

  @MainActor
  private func hydrate(force: Bool) async {
    if model.identity == nil || force { await model.loadIdentity(bot, sync: syncService) }
    guard !hydrated || force, let identity = model.identity else { return }
    draft = identity.systemPromptExtension ?? ""
    hydrated = true
  }

  @MainActor
  private func save() async {
    guard dirty else { return }
    dirty = false
    var patch = CtoIdentityPatch()
    patch.systemPromptExtension = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    do {
      try await model.updateIdentity(patch, bot: bot, sync: syncService)
      error = nil
    } catch let failure {
      dirty = true
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func loadPromptPreview() async {
    promptLoading = true
    promptError = nil
    defer { promptLoading = false }
    do {
      promptPreview = try await model.previewSystemPrompt(bot: bot, sync: syncService)
    } catch let failure {
      promptError = failure.localizedDescription
    }
  }
}

// MARK: - Computer (Move)

struct BotMovePage: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  var fixtureHomes: [BotHomeChoice]? = nil
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = BotsStore.shared
  @EnvironmentObject private var machineFleet: MachineFleet
  @Environment(\.dismiss) private var dismiss
  @State private var pickedId: String?
  @State private var busy = false
  @State private var error: String?
  @State private var note: String?

  private var choices: [BotHomeChoice] {
    fixtureHomes ?? syncPublishes.service.botHomeChoices(fleet: machineFleet).filter { $0.live || $0.isCloud }
  }

  private func isCurrent(_ choice: BotHomeChoice) -> Bool {
    switch bot.home {
    case .machine(let deviceId, _, _, _):
      return !choice.isCloud && choice.deviceId?.lowercased() == deviceId.lowercased()
    case .cloud: return choice.isCloud
    case nil: return false
    }
  }

  private var currentId: String? { choices.first(where: isCurrent)?.id }

  private var picked: BotHomeChoice? {
    choices.first { $0.id == pickedId && !isCurrent($0) && $0.refusal == nil }
  }

  private var currentName: String {
    choices.first(where: isCurrent)?.name ?? (bot.home?.isCloud == true ? Brand.cloudName : "Current")
  }

  var body: some View {
    let tint = bot.look.tintColor
    return ADESettingsPage(title: "Computer", subtitle: BotSettingsRoute.home.subtitle) {
      HStack(spacing: 14) {
        ZStack {
          Circle()
            .fill(RadialGradient(colors: [tint.opacity(0.26), tint.opacity(0)], center: .center, startRadius: 0, endRadius: 34))
            .frame(width: 64, height: 64)
          BotAvatarView(look: bot.look, size: 52, state: busy ? .thinking : .still)
        }
        VStack(alignment: .leading, spacing: 6) {
          Text(bot.name)
            .font(.system(.headline, design: .rounded))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          HStack(spacing: 6) {
            Text(currentName)
              .font(.caption.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(ADEKit.track, in: Capsule())
              .lineLimit(1)
            Image(systemName: "arrow.right")
              .font(.system(size: 10, weight: .bold))
              .foregroundStyle(ADEColor.textMuted)
            Text(picked?.name ?? "Choose")
              .font(.caption.weight(picked == nil ? .regular : .semibold))
              .foregroundStyle(picked == nil ? ADEColor.textMuted : tint)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(picked == nil ? Color.clear : tint.opacity(0.14), in: Capsule())
              .overlay(
                Capsule().strokeBorder(
                  picked == nil ? ADEKit.rule : tint.opacity(0.35),
                  style: picked == nil ? StrokeStyle(lineWidth: 1, dash: [3, 2]) : StrokeStyle(lineWidth: 1)
                )
              )
              .lineLimit(1)
          }
        }
        Spacer(minLength: 0)
      }
      .padding(14)
      .background(
        ZStack {
          ADEColor.surfaceBackground
          LinearGradient(colors: [tint.opacity(0.12), tint.opacity(0.02)], startPoint: .topLeading, endPoint: .bottomTrailing)
        }
      )
      .clipShape(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
          .strokeBorder(tint.opacity(0.22), lineWidth: 1)
      )

      if bot.status?.working == true {
        ADESettingsNotice(
          message: "\(bot.name) is working now. Moving stops its current turn and carries its saved history over.",
          tone: .warn
        )
      }

      ADESettingsSection(
        "Where it lives",
        hint: note ?? "Full conversation, notes, rules and routines move with it. Running child chats stay on the old computer."
      ) {
        ADESettingsRows {
          ForEach(choices) { choice in choiceRow(choice) }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }

      if note == nil {
        Button {
          Task { await move() }
        } label: {
          HStack(spacing: 8) {
            if busy { ProgressView().controlSize(.small).tint(.white) }
            Text(busy ? "Moving…" : picked.map { "Move to \($0.name)" } ?? "Pick a destination")
              .font(.headline)
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 13)
          .foregroundStyle(picked == nil ? ADEColor.textMuted : Color.white)
          .background(
            picked == nil ? ADEColor.surfaceBackground : tint,
            in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
          )
        }
        .buttonStyle(.plain)
        .disabled(picked == nil || busy)
      }
    }
  }

  private func choiceRow(_ choice: BotHomeChoice) -> some View {
    let current = isCurrent(choice)
    let selected = choice.id == (pickedId ?? currentId)
    let tint = bot.look.tintColor
    return Button {
      pickedId = choice.id
      ADEHaptics.light()
    } label: {
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: choice.symbol, tint: choice.isCloud ? .blue : .teal, size: 28)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(choice.name).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
            if current {
              Text("Current")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(ADEColor.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(ADEKit.track, in: Capsule())
            } else if choice.isCloud {
              Text("Always on")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(selected ? tint : ADEColor.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background((selected ? tint.opacity(0.14) : ADEKit.track), in: Capsule())
            }
          }
          if let refusal = choice.refusal {
            Text(refusal).font(.footnote).foregroundStyle(ADEColor.textMuted)
          }
        }
        Spacer(minLength: 8)
        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
          .foregroundStyle(selected ? tint : ADEColor.textMuted)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .contentShape(Rectangle())
      .opacity(choice.refusal != nil ? 0.55 : 1)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(current || choice.refusal != nil || busy)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  @MainActor
  private func move() async {
    guard let picked, !busy, !model.isFixture else { return }
    busy = true
    error = nil
    defer { busy = false }
    let next = picked.home()
    let previousHome = bot.home
    let fromHome: [String: Any]? = previousHome.map { prior in
      var dict: [String: Any] = [:]
      switch prior {
      case .machine(let deviceId, _, _, _):
        dict["deviceId"] = deviceId
      case .cloud(let instanceId, let deviceId, let machineKey, _, _):
        if let deviceId { dict["deviceId"] = deviceId }
        if let machineKey { dict["machineKey"] = machineKey }
        if let instanceId { dict["cloudInstanceId"] = instanceId }
      }
      if let sessionId = bot.status?.sessionId { dict["sessionId"] = sessionId }
      return dict
    }
    if let previousHome, !previousHome.isCloud {
      _ = try? await syncPublishes.service.botsCall(bot, method: "flushAccountCopy")
    }
    do {
      try await store.write(BotRegistryWrite(part: .home, botId: bot.id, value: next.json))
    } catch let failure {
      error = failure.localizedDescription
      return
    }
    model.savedTick += 1
    if next.isCloud {
      dismiss()
      return
    }
    var moved = bot
    moved.home = next
    var adoptArgs: [String: Any] = ["home": next.json]
    if let fromHome, !fromHome.isEmpty { adoptArgs["fromHome"] = fromHome }
    for attempt in 0..<3 {
      do {
        _ = try await syncPublishes.service.botsCall(moved, method: "adoptAccountCopy", args: adoptArgs)
        dismiss()
        return
      } catch {
        if attempt < 2 { try? await Task.sleep(nanoseconds: UInt64(1_500_000_000 * (attempt + 1))) }
      }
    }
    note = "\(bot.name) lives on \(picked.name) now. Its notes and conversation come along once that computer catches up."
  }
}

// MARK: - Project

struct BotProjectPage: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = BotsStore.shared
  @State private var error: String?

  private var choices: [BotProjectChoice] {
    var list = syncPublishes.service.botProjectChoices
    if let note = bot.project, let key = BotRegistry.accountRepoScopeKey(note.origin), !list.contains(where: { $0.id == key }) {
      list.insert(BotProjectChoice(id: key, name: note.name, origin: note.origin), at: 0)
    }
    return list
  }

  private var selectedId: String? { BotRegistry.accountRepoScopeKey(bot.project?.origin) }
  private var isCto: Bool { bot.record.kind == .cto }
  private var isMain: Bool {
    selectedId.map { BotRegistry.mainScout(ofProject: $0, in: store.registry).scout?.id == bot.id } ?? false
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.project.title, subtitle: BotSettingsRoute.project.subtitle) {
      ADESettingsSection(
        "Default project",
        hint: isCto
          ? "A CTO stays with its project. It can still work anywhere you ask."
          : "\(bot.name) starts lanes in this project unless you say otherwise."
      ) {
        ADESettingsRows {
          projectRow(id: nil, name: "None")
          ForEach(choices) { choice in projectRow(id: choice.id, name: choice.name) }
        }
      }

      if let project = bot.project, selectedId != nil {
        ADESettingsSection("Placement") {
          ADESettingsRows {
            ADESettingsRow(
              title: "Main \(Brand.botNoun)",
              hint: "Shows next to Chat and CLI in \(project.name) on your computers.",
              symbol: "star",
              tint: .amber
            ) {
              Toggle("", isOn: Binding(get: { isMain }, set: { next in Task { await setMain(next) } }))
                .labelsHidden()
            }
          }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
  }

  private func projectRow(id: String?, name: String) -> some View {
    let selected = id == selectedId && (id != nil || bot.project == nil)
    return Button {
      Task { await choose(id: id) }
    } label: {
      HStack {
        Text(name)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer()
        if selected {
          Image(systemName: "checkmark")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(isCto)
    .opacity(isCto && !selected ? 0.5 : 1)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  @MainActor
  private func setMain(_ main: Bool) async {
    guard !model.isFixture else { return }
    do {
      for write in BotRegistry.mainScoutWrites(bot, main: main, in: store.registry) { try await store.write(write) }
      error = nil
      model.noteSaved()
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func choose(id: String?) async {
    guard !model.isFixture else { return }
    let value: Any
    if let id, let choice = choices.first(where: { $0.id == id }) {
      value = BotProjectNote(origin: choice.origin, name: choice.name, localDeviceId: nil).json
    } else {
      value = NSNull()
    }
    do {
      try await store.write(BotRegistryWrite(part: .project, botId: bot.id, value: value))
      error = nil
      model.noteSaved()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

// MARK: - Notifications

struct BotNotificationsPage: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  @ObservedObject private var store = BotsStore.shared
  @State private var error: String?

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.notifications.title, subtitle: BotSettingsRoute.notifications.subtitle) {
      ADESettingsSection("Alerts") {
        ADESettingsRows {
          ADESettingsRow(
            title: "Mute",
            hint: "No sound, push alert or unread badge. “Needs you” still shows.",
            symbol: "bell.slash",
            tint: .red
          ) {
            Toggle("", isOn: Binding(get: { bot.muted }, set: { muted in Task { await setMuted(muted) } }))
              .labelsHidden()
          }
        }
      }
      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
  }

  @MainActor
  private func setMuted(_ muted: Bool) async {
    guard !model.isFixture else { return }
    do {
      try await store.write(BotRegistryWrite(part: .mute, botId: bot.id, value: muted))
      error = nil
      model.noteSaved()
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}
