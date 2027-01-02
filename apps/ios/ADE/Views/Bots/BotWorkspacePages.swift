import SwiftUI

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
  @State private var cloudSizeId = cloudDefaultStartSizeId
  /// Chosen for this move, and saved with it.
  @State private var useKeyThere = false
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared

  private var choices: [BotHomeChoice] {
    fixtureHomes ?? syncPublishes.service.botHomeChoices(fleet: machineFleet).filter { $0.live || $0.isCloud }
  }

  /// Moved off DAEX Cloud before, and its computer is still there: it goes back to that one.
  private var keptComputer: CloudServerInstance? {
    bot.home?.isCloud == true ? nil : bot.cloudComputer(in: syncPublishes.service.cloudServerInstances)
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

  /// Its model as it would move, with the key chosen here.
  private var movingBrain: BotBrain? {
    guard var brain = bot.brain else { return nil }
    if useKeyThere, BotRegistry.nativeProvider(modelId: brain.modelId) != nil { brain.useApiKey = true }
    return brain
  }

  /// Whether that model can run on DAEX Cloud; open for any other destination.
  private var cloudRoute: BotCloudRoute { picked?.isCloud == true ? BotCloudKeys.route(movingBrain) : .open }

  private var currentName: String {
    choices.first(where: isCurrent)?.name ?? (bot.home?.isCloud == true ? Brand.cloudName : "Current")
  }

  var body: some View {
    let tint = bot.look.tintColor
    return ADESettingsPage(title: "Computer", subtitle: BotSettingsRoute.home.subtitle) {
      ScoutIdentityCard(tint: tint, haloDiameter: 64, name: bot.name) {
        BotAvatarView(look: bot.look, size: 52, state: busy ? .thinking : .still)
      } badge: {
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
        .padding(.top, 3)
      }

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
          if picked?.isCloud == true, let keptComputer {
            BotCloudSizeKept(computer: keptComputer)
          } else if picked?.isCloud == true, !syncPublishes.service.cloudComputersKnown {
            BotCloudComputersUnread()
          } else if picked?.isCloud == true, !cloudPhoneTiers(cloudStore.account?.catalog).isEmpty {
            BotCloudSizePick(sizeId: cloudSizeId) { cloudSizeId = $0 }
              .disabled(busy)
          }
        }
      }

      if cloudRoute != .open {
        BotCloudKeyNotice(
          route: cloudRoute, disabled: busy, isFixture: model.isFixture,
          onUseSubscription: useKeyThere && bot.brain?.useApiKey != true ? { useKeyThere = false } : nil
        ) { useKeyThere = true }
      }

      if bot.home?.isCloud == true {
        ADESettingsSection("Size", hint: bot.home?.isUnmadeCloud == true && syncPublishes.service.cloudComputersKnown && bot.cloudComputer(in: syncPublishes.service.cloudServerInstances) == nil ? "Its computer starts with your first message." : nil) {
          BotCloudSizeRow(bot: bot)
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
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: tint))
        .disabled(picked == nil || busy || cloudRoute.refusal != nil || (picked?.isCloud == true && keptComputer == nil && (!syncPublishes.service.cloudComputersKnown || cloudStore.startRefusal(cloudStartSize(tierId: cloudSizeId)) != nil)))
      }
    }
  }

  private func choiceRow(_ choice: BotHomeChoice) -> some View {
    let current = isCurrent(choice)
    let selected = choice.id == (pickedId ?? currentId)
    let tint = bot.look.tintColor
    return Button {
      pickedId = choice.id
      useKeyThere = false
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
    guard let picked, !busy, !model.isFixture, cloudRoute.refusal == nil else { return }
    busy = true
    error = nil
    defer { busy = false }
    let next = picked.home(cloudSizeId: keptComputer?.cloudTier(cloudStore.account?.catalog)?.id ?? cloudSizeId)
    let previousHome = bot.home
    let fromHome: [String: Any]? = previousHome.map { prior in
      var dict: [String: Any] = [:]
      switch prior {
      case .machine(let deviceId, _, _, _):
        dict["deviceId"] = deviceId
      case .cloud(let instanceId, let deviceId, let machineKey, _, _, _):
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
      var writes = [BotRegistryWrite(part: .home, botId: bot.id, value: next.json)]
      // Send the destination and the key chosen for it in one account write.
      if next.isCloud, useKeyThere, let movingBrain {
        writes.append(BotRegistryWrite(part: .brain, botId: bot.id, value: movingBrain.json))
      }
      try await store.write(writes, expecting: bot)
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
