import SwiftUI
import UIKit

// A scout's settings (desktop `BotSettings` + `CtoSettingsPage`), built on the
// Main Settings design system (`ADEKitSettings` + `DuoSettingsSplit`):
//   Identity     Look (name, animal, colour, personality), Instructions (+ full prompt)
//   Intelligence Brain (model, refresh context), Memory (rules, skills, notes,
//                about you, open work, archive), Routines (upcoming, run now, cancel, recently ran)
//   Workspace    Computer (move), Project (+ main scout), Texting (while offered), Notifications (mute)
//   Danger zone  Delete
//
// - Name, look, personality, brain, project, mute and delete live in account registry rows:
//   saved from anywhere, also while the home rests or is off.
// - Memory, skills, routines, instructions, context refresh and prompt live on the home
//   machine and go through `bots.call`.
//
// Each page lives in its own file: BotLookPage, BotBrainPage, BotMemoryPage,
// BotRoutinesPage, BotInstructionsPage, BotWorkspacePages, BotTextingPage.

/// The settings sections a scout and the project CTO share, with one title,
/// symbol and tint each.
enum ScoutSettingsSection: String, CaseIterable {
  case look, instructions, brain, memory, routines

  var title: String {
    switch self {
    case .look: return "Look"
    case .instructions: return "Instructions"
    case .brain: return "Brain"
    case .memory: return "Memory"
    case .routines: return "Routines"
    }
  }

  var symbol: String {
    switch self {
    case .look: return "paintpalette"
    case .instructions: return "text.alignleft"
    case .brain: return "cpu"
    case .memory: return "bookmark"
    case .routines: return "arrow.triangle.2.circlepath"
    }
  }

  var tint: ADESettingsTint {
    switch self {
    case .look: return .pink
    case .instructions: return .violet
    case .brain: return .blue
    case .memory: return .amber
    case .routines: return .green
    }
  }
}

/// The summary card on top of a settings home (and the Move page): the
/// avatar, the name, one line under it and an optional badge. With a tint it
/// sits on a soft halo and gradient in that colour; without, a plain card.
struct ScoutIdentityCard<Avatar: View, Badge: View>: View {
  var tint: Color? = nil
  var haloDiameter: CGFloat = 68
  let name: String
  var subtitle: String? = nil
  @ViewBuilder var avatar: () -> Avatar
  @ViewBuilder var badge: () -> Badge

  var body: some View {
    if let tint {
      content
        .background {
          ZStack {
            ADEColor.surfaceBackground
            LinearGradient(colors: [tint.opacity(0.11), tint.opacity(0.02)], startPoint: .topLeading, endPoint: .bottomTrailing)
          }
        }
        .clipShape(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
            .strokeBorder(tint.opacity(0.22), lineWidth: 1)
        )
    } else {
      content.adeKitCard(padding: nil)
    }
  }

  private var content: some View {
    HStack(spacing: 14) {
      ZStack {
        if let tint {
          Circle()
            .fill(RadialGradient(colors: [tint.opacity(0.28), tint.opacity(0)], center: .center, startRadius: 0, endRadius: haloDiameter / 2 + 2))
            .frame(width: haloDiameter, height: haloDiameter)
        }
        avatar()
      }
      VStack(alignment: .leading, spacing: 3) {
        Text(name)
          .font(.system(.title3, design: .rounded).weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let subtitle {
          Text(subtitle)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
        badge()
      }
      Spacer(minLength: 0)
    }
    .padding(14)
  }
}

extension ScoutIdentityCard where Badge == EmptyView {
  init(tint: Color? = nil, haloDiameter: CGFloat = 68, name: String, subtitle: String? = nil, @ViewBuilder avatar: @escaping () -> Avatar) {
    self.init(tint: tint, haloDiameter: haloDiameter, name: name, subtitle: subtitle, avatar: avatar, badge: { EmptyView() })
  }
}

enum BotSettingsRoute: String, CaseIterable, Identifiable, Hashable {
  case look, instructions, brain, memory, routines, home, project, texting, notifications

  var id: String { rawValue }

  /// The section the project CTO's settings share, if any.
  var section: ScoutSettingsSection? { ScoutSettingsSection(rawValue: rawValue) }

  var title: String {
    switch self {
    case .look, .instructions, .brain, .memory, .routines: return section?.title ?? ""
    case .home: return "Computer"
    case .project: return "Project"
    case .texting: return "Texting"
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
    case .texting: return "Text this \(Brand.botNoun) from Messages."
    case .notifications: return "Sound, push alerts and unread badges."
    }
  }

  var symbol: String {
    switch self {
    case .look, .instructions, .brain, .memory, .routines: return section?.symbol ?? ""
    case .home: return "desktopcomputer"
    case .project: return "folder"
    case .texting: return "message"
    case .notifications: return "bell"
    }
  }

  var tint: ADESettingsTint {
    switch self {
    case .look, .instructions, .brain, .memory, .routines: return section?.tint ?? .slate
    case .home: return .teal
    case .project: return .blue
    case .texting: return .green
    case .notifications: return .red
    }
  }

  /// A pushed page's key (its `rawValue`, not its display title).
  static func from(key: String) -> BotSettingsRoute {
    BotSettingsRoute(rawValue: key) ?? .look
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
  /// The open page's `rawValue`.
  @State private var openPageKey: String?
  @State private var pendingDelete: BotSummary?
  @State private var addingContact = false
  @State private var deleteError: String?

  private var bot: BotSummary? { fixture?.bot ?? store.bot(botId) }

  var body: some View {
    Group {
      if let bot {
        if duo.isWide {
          DuoSettingsSplit(
            onClose: { dismiss() },
            landingTitle: (initialRoute ?? .look).rawValue,
            openPage: $openPageKey
          ) {
            home(bot)
          } landing: {
            BotSettingsPage(route: initialRoute ?? .look, botId: botId, model: model, fixture: fixture)
          } page: { key in
            BotSettingsPage(route: BotSettingsRoute.from(key: key), botId: botId, model: model, fixture: fixture)
          }
        } else {
          NavigationStack(path: Binding(
            get: { openPageKey.map { [$0] } ?? [] },
            set: { openPageKey = $0.first }
          )) {
            home(bot)
              .environment(\.settingsRootPush, SettingsRootPushAction { openPageKey = $0 })
              .navigationDestination(for: String.self) { key in
                BotSettingsPage(route: BotSettingsRoute.from(key: key), botId: botId, model: model, fixture: fixture)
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
      if let initialRoute, openPageKey == nil { openPageKey = initialRoute.rawValue }
    }
    .task {
      guard let bot, fixture == nil else { return }
      await model.texting.read()
      if model.identity == nil { await model.loadIdentity(bot, sync: syncService) }
      if model.memory == nil { await model.loadMemory(bot, sync: syncService) }
      if model.routines.isEmpty { await model.loadRoutines(bot, sync: syncService) }
    }
  }

  private func home(_ bot: BotSummary) -> some View {
    let view = fixture?.home ?? syncService.botHomeView(bot)
    let tint = bot.look.tintColor
    let statusLabel = view.offline
      ? "\(view.label) · \(view.awake ? "Not connected" : "Offline")"
      : view.kind == .cloud
        ? (view.resting ? "\(Brand.cloudName) · Resting" : Brand.cloudName)
        : view.kind == .none
          ? "No computer yet"
          : view.label
    return ADESettingsPage(title: "Settings") {
      // Identity summary card
      ScoutIdentityCard(tint: tint, name: bot.name, subtitle: "\(bot.look.animal.label) · \(bot.look.animal.trait)") {
        BotAvatarView(look: bot.look, size: 54, state: .still, offline: view.offline)
      } badge: {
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
          // Absent, not "Off", when this account isn't offered texting.
          if let texts = model.texting.texts, texts != .hidden {
            navRow(.texting, value: texts.rowValue(botId: bot.id))
          }
          navRow(.notifications, value: bot.muted ? "Muted" : "On")
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        ADESettingsRows {
          ADESettingsActionRow(title: "Add to Contacts", symbol: "person.crop.circle.badge.plus") { addingContact = true }
        }
        Text("The card has a link that calls \(bot.name) in \(Brand.name).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.horizontal, 4)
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
    .sheet(isPresented: $addingContact) {
      NewContactSheet(contact: ScoutContact.contact(bot, number: textingNumber(bot))) { addingContact = false }
        .ignoresSafeArea()
    }
    .toolbar {
      ToolbarItem(placement: .topBarLeading) { BotSavedBadge(model: model) }
        .sharedBackgroundVisibility(.hidden)
    }
  }

  private func textingNumber(_ bot: BotSummary) -> String? {
    guard case .on(let line) = model.texting.texts, line.botId == bot.id else { return nil }
    return line.number
  }

  private func navRow(_ route: BotSettingsRoute, symbolOverride: String? = nil, value: String?) -> some View {
    ADESettingsPageLink(title: route.rawValue, shape: .sidebar) {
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
        case .texting: BotTextingPage(bot: bot, model: model.texting)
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
func botHomePartsLine(_ bot: BotSummary, home: BotHomeView) -> String? {
  if home.offline { return "These live on \(home.label). They open once that computer is back." }
  if home.kind == .none { return "Choose where \(bot.name) lives first." }
  if home.resting && home.fleetKey == nil { return "These open once its \(Brand.cloudName) computer starts, with its first message." }
  return nil
}

/// A resting cloud home's parts: one tap wakes it (a call wakes it), or signs
/// it in again when its computer lost its DAEX sign-in.
struct BotWakeLine: View {
  let bot: BotSummary
  let onAwake: () async -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var computerActions = CloudComputerActions.shared
  @State private var waking = false
  @State private var error: String?

  private var signedOutComputer: CloudServerInstance? {
    let sync = syncPublishes.service
    return sync.cloudServerInstance(fleetKey: sync.botHomeView(bot).fleetKey).flatMap { $0.signedOut ? $0 : nil }
  }

  var body: some View {
    let signedOut = signedOutComputer
    let signingIn = computerActions.isSigningIn(signedOut?.id)
    VStack(alignment: .leading, spacing: 10) {
      Text(signedOut != nil
        ? "These live on its \(Brand.cloudName) computer. \(CloudMacWords.signedOutDetail(signingIn: signingIn))"
        : "These live on its \(Brand.cloudName) computer, which is resting.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Button {
        Task { @MainActor in
          waking = true
          error = nil
          defer { waking = false }
          let sync = syncPublishes.service
          guard let fleetKey = sync.botHomeView(bot).fleetKey else {
            error = "\(bot.name)'s \(Brand.cloudName) computer is still starting. Try again in a minute."
            return
          }
          if let box = sync.cloudServerInstance(fleetKey: fleetKey), box.signedOut {
            guard await signInCloudComputerAgain(instanceId: box.id, name: "\(bot.name)'s computer", sync: sync) else { return }
          }
          let woke = await sync.wakeCloudComputer(fleetKey: fleetKey, reason: .userButton)
          if woke || sync.botHomeView(bot).live {
            await onAwake()
          } else {
            error = sync.cloudWakeFailure(fleetKey: fleetKey) ?? "\(bot.name)'s \(Brand.cloudName) computer didn't come up. Try again."
          }
        }
      } label: {
        HStack(spacing: 6) {
          if waking || signingIn { ProgressView().controlSize(.small) }
          Text(signingIn ? "Signing in…" : waking ? "Waking…" : signedOut != nil ? CloudMacWords.signInLabel : "Wake to change")
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(waking || signingIn)
      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: nil)
  }
}
