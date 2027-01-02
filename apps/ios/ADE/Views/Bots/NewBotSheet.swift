import SwiftUI

// Making a scout (desktop `NewBotSheet`): a name, a look (from the name until
// the person picks one), where it lives and, if they like, a project. The
// person tells it its job in its first message, on its page.
//
// The registry rows are account calls (no pin): the record, then its home,
// then the project note. A scout on one of the person's computers is made
// there by its first call; one on DAEX Cloud gets its computer with its
// first message.

struct NewBotSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject var store: BotsStore
  /// The new scout's id, once its rows are saved.
  let onMade: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var pickedLook: BotLook?
  @State private var lookOpen = false
  @State private var appeared = false
  @State private var whereId: String?
  @State private var projectId = ""
  /// The person's own choice of "main scout"; nil follows whether the project has one.
  @State private var pickedMain: Bool?
  @State private var busy = false
  @State private var errorText: String?
  @State private var scrollPosition = ScrollPosition()
  /// Reused across retries inside this open sheet so a partial write never orphans or duplicates a scout.
  @State private var pendingId: String?
  /// Its model, picked for one home (another home lists other models); nil leaves it to the home.
  @State private var brainPick: (whereId: String, modelId: String, provider: String, reasoningEffort: String?, useApiKey: Bool)?
  @State private var pickingBrain = false
  /// The size its DAEX Cloud computer starts at: Small unless picked, the big work goes to lanes.
  @State private var cloudSizeId = cloudDefaultStartSizeId
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared
  @FocusState private var nameFocused: Bool

  /// Fixture choices for the preview screens; nil reads this phone's state.
  var fixtureHomes: [BotHomeChoice]? = nil
  var fixtureProjects: [BotProjectChoice]? = nil
  /// Opens the look picker at once (the `bots-new-look` preview screen).
  var fixtureLookOpen = false
  var fixtureWhereId: String? = nil
  var fixtureBrain: BotBrain? = nil

  private var look: BotLook {
    if let pickedLook { return pickedLook }
    let seed = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return defaultBotLookFor(seed.isEmpty ? Brand.botNoun : seed, taken: store.bots.map(\.look))
  }

  /// Connected computers and DAEX Cloud (desktop lists the connected ones only).
  private var homes: [BotHomeChoice] {
    fixtureHomes ?? syncService.botHomeChoices(fleet: machineFleet).filter { $0.live || $0.isCloud }
  }

  private var projects: [BotProjectChoice] { fixtureProjects ?? syncService.botProjectChoices }

  private var selectedHome: BotHomeChoice? { selection(in: homes) }

  private func selection(in homes: [BotHomeChoice]) -> BotHomeChoice? {
    if let whereId, let match = homes.first(where: { $0.id == whereId }) { return match }
    return homes.first { !$0.isCloud } ?? homes.first { $0.refusal == nil }
  }

  /// The picked project's main scout; a project without one yet gets this one unless the person says no.
  private var projectMain: (scout: BotSummary?, none: Bool) {
    guard let scope = BotRegistry.accountRepoScopeKey(projects.first { $0.id == projectId }?.origin) else { return (nil, false) }
    return BotRegistry.mainScout(ofProject: scope, in: store.registry)
  }
  private var isMain: Bool {
    pickedMain ?? (store.loaded && (projectMain.scout == nil || projectMain.scout?.id == pendingId))
  }
  private var waitingProjectMain: Bool {
    !projectId.isEmpty && pickedMain == nil && !store.loaded && store.lastError == nil
  }

  /// The pick for the home picked now, if any.
  private var brain: (modelId: String, provider: String, reasoningEffort: String?, useApiKey: Bool)? {
    guard let brainPick, let selectedHome, brainPick.whereId == selectedHome.id else { return nil }
    return (brainPick.modelId, brainPick.provider, brainPick.reasoningEffort, brainPick.useApiKey)
  }

  /// The pick as the registry stores it.
  private var brainRecord: BotBrain? {
    brain.map { BotBrain(modelId: $0.modelId, reasoningEffort: $0.reasoningEffort, useApiKey: $0.useApiKey ? true : nil) }
  }

  /// What the picked model runs on, on DAEX Cloud; always open on a person's computer.
  private var cloudRoute: BotCloudRoute {
    selectedHome?.isCloud == true ? BotCloudKeys.route(brainRecord) : .open
  }

  /// Where the picker reads models before the scout exists: that computer, or DAEX Cloud's own list.
  private var brainMachineKey: String? {
    guard let selectedHome, !selectedHome.isCloud, let deviceId = selectedHome.deviceId else { return nil }
    let key = HiddenMachineStore.fleetKey(deviceId: deviceId)
    return key == syncService.workspaceMachineKey ? nil : key
  }

  private var cleanName: String? { BotRegistry.normalizeName(name) }
  private var full: Bool { store.bots.count >= BotRegistry.maxPerAccount }
  private var canMake: Bool {
    guard let selectedHome else { return false }
    if selectedHome.isCloud, cloudStore.startRefusal(cloudStartSize(tierId: cloudSizeId)) != nil { return false }
    if cloudRoute.refusal != nil { return false }
    return cleanName != nil && selectedHome.refusal == nil && !busy && !full && !waitingProjectMain
  }

  var body: some View {
    let look = look
    let homes = homes
    let selectedHome = selection(in: homes)
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          header(look)
          CtoSectionTitle(title: "Where it lives")
          if homes.isEmpty {
            ADEEmptyStateView(
              symbol: "desktopcomputer", title: "No computers connected",
              message: "Connect a computer to choose a home for your \(Brand.botNoun).",
              tint: look.tintColor
            )
          } else {
            ADESettingsRows {
              ForEach(homes) { choice in
                homeRow(choice, selected: selectedHome?.id == choice.id, tint: look.tintColor)
              }
              if selectedHome?.isCloud == true, !cloudPhoneTiers(cloudStore.account?.catalog).isEmpty {
                BotCloudSizePick(sizeId: cloudSizeId) { cloudSizeId = $0 }
                  .disabled(busy)
              }
            }
          }
          if selectedHome != nil {
            CtoSectionTitle(title: "Model")
            brainButton
            if cloudRoute != .open {
              BotCloudKeyNotice(route: cloudRoute, disabled: busy, isFixture: fixtureHomes != nil, onUseSubscription: { brainPick?.useApiKey = false }) {
                brainPick?.useApiKey = true
              }
                .padding(.top, 8)
            }
            Text("Optional. Its home picks one if you don't.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.top, 6)
          }
          CtoSectionTitle(title: "Project")
          projectPicker
          Text("Optional. It starts lanes in this project unless you say otherwise.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.top, 6)
          if let project = projects.first(where: { $0.id == projectId }) {
            Toggle(isOn: Binding(get: { isMain }, set: { pickedMain = $0 })) {
              VStack(alignment: .leading, spacing: 2) {
                Text("Main \(Brand.botNoun)")
                  .foregroundStyle(ADEColor.textPrimary)
                Text("Shows next to Chat and CLI in \(project.name) on your computers" + (projectMain.scout.map { ", in place of \($0.name)" } ?? ""))
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
            }
            .padding(.top, 14)
            .disabled(busy)
          }
          if let selectedHome {
            Text(selectedHome.isCloud
              ? "Starts its \(Brand.cloudName) computer on your first message. Move it anytime."
              : "Ready on \(selectedHome.name) right away. Move it to \(Brand.cloudName) or another computer anytime.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.top, 14)
          }
          if full {
            ADESettingsNotice(message: "An account can have \(BotRegistry.maxPerAccount) \(Brand.botsNoun). Delete one to make another.", tone: .warn)
              .padding(.top, 16)
          }
          if let errorText {
            ADENoticeCard(
              title: "Couldn't finish setup", message: errorText,
              icon: "exclamationmark.triangle", tint: ADEColor.danger,
              actionTitle: canMake ? "Try again" : nil, action: { Task { await make() } }
            )
            .padding(.top, 16)
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.bottom, 44)
      }
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition($scrollPosition)
      .onChange(of: errorText) { _, error in
        if error != nil { scrollPosition.scrollTo(edge: .bottom) }
      }
      .adeAtmosphericBackground(.sheet, accent: look.tintColor)
      .navigationTitle("New \(Brand.botNoun)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Cancel") { dismiss() }
            .disabled(busy)
        }
        ToolbarItem(placement: .topBarTrailing) {
          if busy {
            ADELoadingIndicator(compact: true)
              .accessibilityElement(children: .ignore)
              .accessibilityLabel("Creating \(Brand.botNoun)")
          } else {
            Button("Make it") { Task { await make() } }
              .fontWeight(.semibold)
              .disabled(!canMake)
          }
        }
      }
      .interactiveDismissDisabled(busy)
      .sheet(isPresented: $pickingBrain) {
        WorkModelPickerSheet(
          currentModelId: brain?.modelId ?? "",
          currentProvider: brain?.provider ?? "claude",
          currentReasoningEffort: brain?.reasoningEffort ?? "",
          currentCodexFastMode: false,
          launchAvailabilityMode: .chat,
          lanes: [],
          commandScope: .personal,
          personalMachineKey: brainMachineKey,
          isBusy: busy,
          modelFilter: { botProviderAllowed($0.provider) },
          // No computer exists for a new DAEX Cloud scout: DAEX Cloud's own list.
          cloudCatalog: selectedHome?.isCloud == true ? (cloudLaunches.catalog ?? .pending) : nil,
          onSelect: { option, reasoning, runtimeProvider, _ in
            pickingBrain = false
            guard let whereId = self.selectedHome?.id else { return }
            // The key they chose stays while the model stays with its provider.
            let keepsKey = BotRegistry.keepsApiKey(brainRecord, next: option.id)
            brainPick = (whereId, option.id, workNormalizedChatProvider(runtimeProvider), reasoning, keepsKey)
          }
        )
        .environmentObject(syncService)
      }
      .task(id: selectedHome?.isCloud == true) {
        if selectedHome?.isCloud == true, fixtureHomes == nil { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
      }
      .navigationDestination(isPresented: $lookOpen) {
        NewBotLookStep(look: Binding(get: { self.look }, set: { pickedLook = $0 }), name: $name)
      }
      .onAppear {
        // Once: coming back from the look step keeps the keyboard down.
        guard !appeared else { return }
        appeared = true
        nameFocused = fixtureHomes == nil && !fixtureLookOpen
        if fixtureLookOpen { lookOpen = true }
        if let fixtureWhereId {
          whereId = fixtureWhereId
          if let fixtureBrain, let modelId = fixtureBrain.modelId {
            brainPick = (fixtureWhereId, modelId, BotRegistry.nativeProvider(modelId: modelId)?.rawValue ?? "unknown", fixtureBrain.reasoningEffort, fixtureBrain.useApiKey == true)
          }
          scrollPosition.scrollTo(edge: .bottom)
        }
      }
    }
  }

  private func header(_ look: BotLook) -> some View {
    let tint = look.tintColor
    return VStack(spacing: 14) {
      VStack(spacing: 8) {
        Button {
          lookOpen = true
        } label: {
          BotAvatarView(look: look, size: 96, state: .still, label: "\(cleanName ?? Brand.botNoun)'s look")
            .background { CtoAvatarHalo(color: tint, diameter: 202) }
            .overlay(alignment: .bottomTrailing) {
              Image(systemName: "pencil")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .frame(width: 28, height: 28)
                .background(ADEKit.surface, in: Circle())
                .overlay(ADEKitRim(shape: Circle(), tint: tint))
            }
            .contentShape(Circle())
        }
        .buttonStyle(ADEPressableCardStyle())
        .accessibilityLabel("Change its look")
        .accessibilityValue(look.animal.label)

        TextField("Name it", text: $name, prompt: Text("Name it").foregroundStyle(ADEColor.textSecondary))
          .font(.system(.title3, design: .rounded).weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
          .textInputAutocapitalization(.words)
          .submitLabel(.done)
          .focused($nameFocused)
          .onSubmit { Task { await make() } }
          .padding(.horizontal, 12)
          .frame(minHeight: 46)
          .background(ADEKit.surface, in: Capsule())
          .overlay(ADEKitRim(shape: Capsule(), tint: nameFocused ? tint : nil))
          .frame(maxWidth: 260)
          .accessibilityLabel("Name")

        Text("\(look.animal.label) · \(look.animal.trait)")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      }

      quickLookPicker(look, tint: tint)
    }
    .padding(.top, 16)
  }

  private func quickLookPicker(_ look: BotLook, tint: Color) -> some View {
    VStack(spacing: 10) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(BotAnimal.allCases) { animal in
            let selected = look.animal == animal
            Button {
              ADEHaptics.light()
              pickedLook = BotLook(animal: animal, color: look.color, skin: look.skin)
            } label: {
              ZStack {
                if selected {
                  Circle()
                    .fill(tint.opacity(0.18))
                    .overlay(Circle().strokeBorder(tint.opacity(0.55), lineWidth: 1.5))
                    .frame(width: 44, height: 44)
                }
                BotAvatarView(look: BotLook(animal: animal, color: look.color), size: 32, state: .still)
                  .scaleEffect(selected ? 1.08 : 0.94)
              }
              .frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(animal.label)
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
        .padding(.horizontal, 4)
      }
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      .defaultScrollAnchor(.center, for: .alignment)

      Divider().padding(.horizontal, ADEKit.inset)
      HStack(spacing: 0) {
        ForEach(BotSkinID.allCases) { skin in
          let selected = look.skin == skin
          Button {
            ADEHaptics.light()
            pickedLook = BotLook(animal: look.animal, color: look.color, skin: skin)
          } label: {
            ZStack {
              Circle()
                .fill(ADEKit.track.opacity(0.6))
                .frame(width: 34, height: 34)
              BotAvatarView(look: BotLook(animal: look.animal, color: look.color, skin: skin), size: 28, state: .still)
              if selected {
                Circle()
                  .strokeBorder(tint, lineWidth: 2)
                  .frame(width: 40, height: 40)
              }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(skin.label)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
      .frame(maxWidth: 360)
    }
    .padding(.vertical, 12)
    .adeKitCard(padding: nil, radius: 20)
  }

  private func homeRow(_ choice: BotHomeChoice, selected: Bool, tint: Color) -> some View {
    let blocked = choice.refusal != nil
    return Button {
      whereId = choice.id
      ADEHaptics.light()
    } label: {
      HStack(spacing: 12) {
        ZStack {
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(selected ? tint.opacity(0.16) : ADEKit.track.opacity(0.7))
            .frame(width: 36, height: 36)
          Image(systemName: choice.symbol)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(selected ? tint : ADEColor.textSecondary)
        }
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(choice.name)
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
            if choice.isCloud {
              Text("Always on")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background((selected ? tint.opacity(0.14) : ADEKit.track), in: Capsule())
            }
          }
          if let detail = choice.refusal ?? (choice.isCloud ? "Works while your computers are off" : nil) {
            Text(detail)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer(minLength: 8)
        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
          .font(.system(size: 18))
          .foregroundStyle(selected ? tint : ADEColor.textSecondary)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
      .background(selected ? tint.opacity(0.06) : Color.clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
    .disabled(blocked || busy)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var brainButton: some View {
    Button {
      pickingBrain = true
    } label: {
      HStack {
        if let brain {
          WorkProviderBareLogo(provider: brain.provider, fallbackSymbol: providerIcon(brain.provider), tint: providerTint(brain.provider), size: 20)
            .frame(width: 36, height: 36)
          Text(workKnownModelDisplayName(brain.modelId) ?? prettyWorkChatModelName(brain.modelId))
            .foregroundStyle(ADEColor.textPrimary)
          if let effort = brain.reasoningEffort, !effort.isEmpty {
            Text(effort.capitalized)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
        } else {
          ADESettingsIconTile(symbol: "cpu", tint: .blue, size: 36)
          Text("Its home picks")
            .foregroundStyle(ADEColor.textSecondary)
        }
        Spacer()
        Image(systemName: "chevron.right")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .adeKitCard(padding: nil)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(busy || fixtureHomes != nil)
    .accessibilityLabel("Model")
    .accessibilityValue(brain.map { workKnownModelDisplayName($0.modelId) ?? prettyWorkChatModelName($0.modelId) } ?? "Its home picks")
  }

  private var projectPicker: some View {
    ADEMenu {
      Picker("Project", selection: $projectId) {
        Text("None").tag("")
        ForEach(projects) { project in
          Text(project.name).tag(project.id)
        }
      }
    } label: {
      HStack {
        ADESettingsIconTile(symbol: "folder", tint: .teal, size: 36)
        Text(projects.first { $0.id == projectId }?.name ?? "None")
          .foregroundStyle(ADEColor.textPrimary)
        Spacer()
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .adeKitCard(padding: nil)
      .contentShape(Rectangle())
    }
    .disabled(busy)
    .onChange(of: projectId) { pickedMain = nil }
    .accessibilityLabel("Project")
    .accessibilityValue(projects.first { $0.id == projectId }?.name ?? "None")
  }

  @MainActor
  private func make() async {
    guard canMake, let cleanName, let home = selectedHome?.home(cloudSizeId: cloudSizeId) else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    let isRetry = pendingId != nil
    let id = pendingId ?? BotRegistry.newBotId()
    pendingId = id
    let record = BotRecord(
      id: id,
      kind: .bot,
      name: cleanName,
      look: look,
      personality: nil,
      createdAt: BotRegistry.nowISO(),
      createdBy: .person,
      deletedAt: nil
    )
    do {
      // Write home/project/brain before the `bot` row so a dropped connection
      // mid-setup never leaves a half-created "No home yet" scout in the list.
      // On retry, also write explicit clears if an optional choice was removed.
      // One batch: a model DAEX Cloud can't run is refused before the first row.
      var writes = [BotRegistryWrite(part: .home, botId: id, value: home.json)]
      if let project = projects.first(where: { $0.id == projectId }) {
        var note = BotProjectNote(origin: project.origin, name: project.name, localDeviceId: nil)
        if isMain { note.mainAt = .some(record.createdAt) }
        writes.append(BotRegistryWrite(part: .project, botId: id, value: note.json))
      } else if isRetry {
        writes.append(BotRegistryWrite(part: .project, botId: id, value: NSNull()))
      }
      // Before its first message: its home starts the chat on this model (a
      // new DAEX Cloud computer reads the row when it boots).
      if let brainRecord {
        writes.append(BotRegistryWrite(part: .brain, botId: id, value: brainRecord.json))
      } else if isRetry {
        writes.append(BotRegistryWrite(part: .brain, botId: id, value: BotBrain(modelId: nil, reasoningEffort: nil).json))
      }
      writes.append(BotRegistryWrite(part: .bot, botId: id, value: record.json))
      try await store.write(writes)
      pendingId = nil
      ADEHaptics.success()
      onMade(id)
      dismiss()
    } catch {
      ADEHaptics.error()
      errorText = error.localizedDescription
      await store.reload()
    }
  }
}

/// The look editor: the scout in its skin with its name, then the animal, then
/// its colour. The new scout's look step draws it large with no box; Settings ›
/// General draws it as one card (`card`).
struct BotLookEditor: View {
  @Binding var look: BotLook
  @Binding var name: String
  /// Shown while the name is empty.
  var namePlaceholder: String
  /// One settings card, the face small beside its name (desktop
  /// `BotLookSettingsCard`); off, the large face over the open grid.
  var card = false
  /// The name field closed (return, or focus moved away).
  var onNameCommit: () -> Void = {}

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @State private var playKey = 0
  @State private var editingName = false
  @FocusState private var nameFocused: Bool

  private var shownName: String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? namePlaceholder : trimmed
  }

  var body: some View {
    Group {
      if card {
        ADESettingsRows {
          cardHero
          BotLookPicker(look: $look)
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 12)
        }
      } else {
        VStack(spacing: 0) {
          hero
          BotLookPicker(look: $look)
            .padding(.top, 18)
        }
      }
    }
    .onChange(of: look) { _, _ in playKey += 1 }
  }

  private func face(size: CGFloat) -> some View {
    BotAvatarView(
      look: look,
      size: size,
      state: playKey == 0 || reduceMotion || scenePhase != .active ? .still : .signature,
      playKey: playKey,
      label: "\(shownName), \(look.animal.label), \(look.skin.label)")
  }

  private var cardHero: some View {
    HStack(spacing: 14) {
      face(size: 64)
        .background { CtoAvatarHalo(color: look.tintColor, diameter: 116) }
      VStack(alignment: .leading, spacing: 0) {
        nameRow
        Text("\(look.animal.label) · \(look.animal.trait)")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .padding(ADEKit.inset)
  }

  private var hero: some View {
    VStack(spacing: 2) {
      face(size: 140)
        .background { CtoAvatarHalo(color: look.tintColor, diameter: 280) }
        .frame(height: 164)
      nameRow
      Text(look.animal.label)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .contentTransition(.opacity)
        .animation(ADEMotion.animation(.easeOut(duration: 0.2), reduceMotion: reduceMotion, scenePhase: scenePhase), value: look.animal)
    }
    .frame(maxWidth: .infinity)
  }

  private var nameFont: Font {
    card ? .system(.title3, design: .rounded).weight(.semibold) : .system(.title, design: .rounded).weight(.bold)
  }

  @ViewBuilder
  private var nameRow: some View {
    if editingName {
      TextField(namePlaceholder, text: $name, prompt: Text(namePlaceholder).foregroundStyle(ADEColor.textSecondary))
        .font(nameFont)
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(card ? .leading : .center)
        .textInputAutocapitalization(.words)
        .submitLabel(.done)
        .focused($nameFocused)
        .onSubmit { finishName() }
        .onAppear { nameFocused = true }
        .onChange(of: nameFocused) { _, focused in
          if !focused { finishName() }
        }
        .padding(.horizontal, card ? 12 : 16)
        .frame(maxWidth: 380, minHeight: card ? 44 : 50)
        .background(ADEKit.surface, in: Capsule())
        .overlay(ADEKitRim(shape: Capsule(), tint: look.tintColor))
        .accessibilityLabel("Name")
    } else {
      Button {
        editingName = true
      } label: {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(shownName)
            .font(nameFont)
            .foregroundStyle(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? ADEColor.textSecondary : ADEColor.textPrimary)
            .multilineTextAlignment(card ? .leading : .center)
            .lineLimit(2)
          Image(systemName: "pencil")
            .font(card ? .footnote.weight(.semibold) : .body.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
        }
        .frame(minHeight: card ? 44 : nil)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Name, \(shownName)")
      .accessibilityHint("Edits the name")
    }
  }

  private func finishName() {
    guard editingName else { return }
    editingName = false
    onNameCommit()
  }
}

/// Step one, the animal (the twelve, drawn as they are); step two, its colour
/// (six round swatches of that animal in each skin). Every face is a still.
/// Also the CTO's Settings › General when its look is an animal.
struct BotLookPicker: View {
  @Binding var look: BotLook

  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Namespace private var selection

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      animals
      Text("Colour")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .padding(.top, 18)
        .padding(.bottom, 8)
        .accessibilityAddTraits(.isHeader)
      skins
    }
  }

  private func choose(_ next: BotLook) {
    guard next != look else { return }
    ADEHaptics.light()
    withAnimation(ADEMotion.animation(.spring(response: 0.38, dampingFraction: 0.72), reduceMotion: reduceMotion, scenePhase: scenePhase)) {
      look = next
    }
  }

  private var animals: some View {
    let columns = Array(repeating: GridItem(.flexible(), spacing: 0), count: typeSize.isAccessibilitySize ? 3 : 4)
    return LazyVGrid(columns: columns, spacing: 0) {
      ForEach(BotAnimal.allCases) { animal in
        let selected = look.animal == animal
        Button {
          choose(BotLook(animal: animal, color: look.color, skin: look.skin))
        } label: {
          ZStack {
            if selected {
              Circle()
                .strokeBorder(look.tintColor.opacity(0.65), lineWidth: 1.5)
                .frame(width: 66, height: 66)
                .background { CtoAvatarHalo(color: look.tintColor, diameter: 88) }
                .matchedGeometryEffect(id: "animal", in: selection)
            }
            // The animal as drawn: the colour row shows it in each skin.
            BotAvatarView(look: BotLook(animal: animal, color: look.color), size: 50, state: .still)
              .scaleEffect(selected ? 1.16 : 1)
          }
          .frame(maxWidth: .infinity, minHeight: 74)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(animal.label)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
  }

  private var skins: some View {
    HStack(spacing: 0) {
      ForEach(BotSkinID.allCases) { skin in
        let selected = look.skin == skin
        Button {
          choose(BotLook(animal: look.animal, color: look.color, skin: skin))
        } label: {
          ZStack {
            Circle()
              .fill(ADEKit.track.opacity(0.55))
              .frame(width: 46, height: 46)
            BotAvatarView(look: BotLook(animal: look.animal, color: look.color, skin: skin), size: 40, state: .still)
            if selected {
              Circle()
                .strokeBorder(look.tintColor, lineWidth: 2)
                .frame(width: 54, height: 54)
                .matchedGeometryEffect(id: "skin", in: selection)
            }
          }
          .frame(maxWidth: .infinity, minHeight: 58)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(skin.label)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
  }
}

/// The new scout's look step, pushed from the sheet's face. What is picked
/// here goes back to the sheet.
struct NewBotLookStep: View {
  @Binding var look: BotLook
  @Binding var name: String

  var body: some View {
    ScrollView {
      BotLookEditor(look: $look, name: $name, namePlaceholder: "Name it")
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.bottom, 44)
    }
    .scrollDismissesKeyboard(.interactively)
    .adeAtmosphericBackground(.sheet, accent: look.tintColor)
    .navigationTitle("Look")
    .navigationBarTitleDisplayMode(.inline)
  }
}

// MARK: - Make this a scout

extension Notification.Name {
  /// A plain chat became a scout (`bots.adoptChat`). userInfo: `botId`, and
  /// `sessionId` of the plain chat, which now leaves the Chats list.
  static let daexChatMadeScout = Notification.Name("daex.chatMadeScout")
}

/// "Make this a scout" on a plain chat (desktop `NewBotSheet` with `adopt`):
/// the new scout's look step, named after the chat, its home fixed to the
/// machine the chat lives on (no picker). The chat's own machine makes it
/// (`bots.adoptChat`, runtime scope); its refusals show as they come.
struct MakeScoutFromChatSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject var store: BotsStore
  let sessionId: String
  /// The chat's machine: its fleet key, nil for the workspace owner.
  let machineKey: String?
  let machineName: String
  /// Where a Lead was when its menu opened: the command goes there or nowhere.
  var place: SyncPlace? = nil
  /// The new scout's id, after the chat's pin (if any) moved to it.
  let onMade: (String) -> Void
  #if DEBUG
  /// Preview screens: nothing is sent; this sentence stands for the machine's answer.
  var fixtureRefusal: String? = nil
  var isFixture = false
  #endif

  @Environment(\.dismiss) private var dismiss
  @State private var name: String
  @State private var pickedLook: BotLook?
  @State private var busy = false
  @State private var errorText: String?
  @State private var scrollPosition = ScrollPosition()

  init(store: BotsStore, sessionId: String, chatTitle: String?, machineKey: String?, machineName: String, place: SyncPlace? = nil, onMade: @escaping (String) -> Void) {
    self.store = store
    self.sessionId = sessionId
    self.machineKey = machineKey
    self.machineName = machineName
    self.place = place
    self.onMade = onMade
    _name = State(initialValue: BotRegistry.normalizeName(chatTitle) ?? "")
  }

  private var look: BotLook {
    if let pickedLook { return pickedLook }
    let seed = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return defaultBotLookFor(seed.isEmpty ? Brand.botNoun : seed, taken: store.bots.map(\.look))
  }

  private var cleanName: String? { BotRegistry.normalizeName(name) }
  private var full: Bool { store.bots.count >= BotRegistry.maxPerAccount }

  private var fixture: Bool {
    #if DEBUG
    return isFixture
    #else
    return false
    #endif
  }

  /// Why it can't be sent now, before any call: the machine is away or too old.
  private var blockedReason: String? {
    if fixture { return nil }
    if !syncService.botAdoptMachineLive(machineKey: machineKey) { return "\(machineName) isn't connected. Its chats become \(Brand.botsNoun) while it is." }
    if !syncService.supportsBotAdopt(machineKey: machineKey) { return "Needs an update on \(machineName)." }
    return nil
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 0) {
          // Where it lives, fixed, and anything in the way: above the look, so
          // a refusal is seen where "Make it" was tapped.
          VStack(alignment: .leading, spacing: 10) {
            Label {
              Text("Lives on \(machineName), where this chat is. Its history comes along.")
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            } icon: {
              Image(systemName: "desktopcomputer")
                .font(.footnote.weight(.medium))
                .foregroundStyle(ADEColor.textSecondary)
            }
            if full {
              ADESettingsNotice(message: "Your account has \(BotRegistry.maxPerAccount) \(Brand.botsNoun), the most it can have. Delete one to make another.", tone: .warn)
            } else if let blockedReason {
              ADESettingsNotice(message: blockedReason, tone: .warn)
            }
            if let errorText {
              ADENoticeCard(
                title: "Couldn't finish setup", message: errorText,
                icon: "exclamationmark.triangle", tint: ADEColor.danger,
                actionTitle: cleanName != nil && !full && blockedReason == nil ? "Try again" : nil,
                action: { Task { await make() } }
              )
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.top, 10)
          BotLookEditor(look: Binding(get: { look }, set: { pickedLook = $0 }), name: $name, namePlaceholder: "Name it")
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.bottom, 44)
      }
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition($scrollPosition)
      .onChange(of: errorText) { _, error in
        if error != nil { scrollPosition.scrollTo(edge: .top) }
      }
      .adeAtmosphericBackground(.sheet, accent: look.tintColor)
      .navigationTitle("Make this a \(Brand.botNoun)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Cancel") { dismiss() }
            .disabled(busy)
        }
        ToolbarItem(placement: .topBarTrailing) {
          if busy {
            ADELoadingIndicator(compact: true)
              .accessibilityElement(children: .ignore)
              .accessibilityLabel("Creating \(Brand.botNoun)")
          } else {
            Button("Make it") { Task { await make() } }
              .fontWeight(.semibold)
              .disabled(cleanName == nil || full || blockedReason != nil)
          }
        }
      }
      .interactiveDismissDisabled(busy)
    }
  }

  @MainActor
  private func make() async {
    guard let cleanName, !full, blockedReason == nil, !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    #if DEBUG
    if isFixture {
      if let fixtureRefusal {
        ADEHaptics.error()
        errorText = fixtureRefusal
      }
      return
    }
    #endif
    // The chat's pin, named before the chat goes.
    let pinId = syncService.chatPinId(fleetKey: machineKey, sessionId: sessionId)
    do {
      let made = try await syncService.botAdoptChat(sessionId: sessionId, name: cleanName, look: look, machineKey: machineKey, at: place)
      ADEHaptics.success()
      // The registry first: a pin for a scout not listed yet would be dropped.
      await store.reload()
      if let pinId, store.isPinned(pinId) {
        await store.updatePins { $0.map { $0 == pinId ? made.botId : $0 } }
      }
      NotificationCenter.default.post(name: .daexChatMadeScout, object: nil, userInfo: ["botId": made.botId, "sessionId": sessionId])
      onMade(made.botId)
      dismiss()
    } catch {
      ADEHaptics.error()
      let message = error.localizedDescription
      // An older brain answers with an unknown action: that is an update, not a failure.
      let missing = message.range(of: "unknown (ade )?action|unsupported|not (a )?function|no handler|isn't available|is too old for", options: [.regularExpression, .caseInsensitive]) != nil
      errorText = missing ? "Needs an update on \(machineName)." : message
    }
  }
}
