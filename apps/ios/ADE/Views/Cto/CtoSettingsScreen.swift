import SwiftUI

// The CTO's settings on iOS (desktop `CtoSettingsPage`): Look, Brain,
// Memory, Routines and Instructions. Every change saves at once and says a
// quiet "Saved"; every call goes to the CTO's home machine.

/// The settings sheet, with its own stack.
struct CtoSettingsScreen: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel
  var initialRoute: CtoSettingsRoute? = nil

  @Environment(\.dismiss) private var dismiss
  @State private var path: [CtoSettingsRoute] = []

  var body: some View {
    NavigationStack(path: $path) {
      CtoSettingsHome(store: store, live: live)
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) {
            Button("Done") { dismiss() }
          }
        }
        .navigationDestination(for: CtoSettingsRoute.self) { route in
          CtoSettingsDestination(route: route, store: store, live: live, closeSettings: { dismiss() })
        }
    }
    .onAppear {
      if let initialRoute, path.isEmpty, initialRoute != .home { path = [initialRoute] }
    }
    .tint(ADEColor.accentText)
    .adeAnalyticsScreen(.ctoSettings)
    .task {
      guard !store.isFixture else { return }
      if store.memory == nil { await store.loadMemory() }
    }
  }
}

/// One settings route's page.
struct CtoSettingsDestination: View {
  let route: CtoSettingsRoute
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel

  var closeSettings: (() -> Void)? = nil

  var body: some View {
    switch route {
    case .home: CtoSettingsHome(store: store, live: live)
    case .look: CtoLookPage(store: store, live: live)
    case .brain: CtoBrainPage(store: store, live: live)
    case .memory: CtoMemoryPage(store: store, live: live)
    case .routines: CtoRoutinesPage(store: store, live: live, closeSettings: closeSettings)
    case .instructions: CtoInstructionsPage(store: store, live: live)
    }
  }
}

/// "Saved" for a moment after each write.
struct CtoSavedBadge: View {
  @ObservedObject var store: CtoStore
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @State private var visibleTick = 0
  @State private var showing = false

  var body: some View {
    Text("Saved")
      .font(.footnote.weight(.medium))
      .foregroundStyle(ADEColor.textSecondary)
      .opacity(showing ? 1 : 0)
      .animation(ADEMotion.animation(.easeOut(duration: 0.2), reduceMotion: reduceMotion, scenePhase: scenePhase), value: showing)
      .onChange(of: store.savedTick) { _, tick in
        visibleTick = tick
        showing = true
      }
      .task(id: visibleTick) {
        guard visibleTick > 0 else { return }
        try? await Task.sleep(nanoseconds: 1_400_000_000)
        if !Task.isCancelled { showing = false }
      }
      .accessibilityHidden(!showing)
  }
}

/// The settings pages' shared chrome: inline title and the quiet "Saved" badge.
extension View {
  func ctoSettingsPage(title: String, store: CtoStore) -> some View {
    self
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if let error = store.errorText {
          ADENoticeCard(
            title: "Settings error", message: error, icon: "exclamationmark.triangle",
            tint: ADEColor.danger, actionTitle: nil, action: nil,
            onDismiss: { store.errorText = nil }
          )
          .ctoReadingColumn()
          .padding(.horizontal, 20)
          .padding(.bottom, 12)
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) { CtoSavedBadge(store: store) }
          .sharedBackgroundVisibility(.hidden)
      }
  }
}

// MARK: - Home

struct CtoSettingsHome: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel
  /// In the pane: go in place instead of pushing.
  var navigate: ((CtoSettingsRoute) -> Void)? = nil

  var body: some View {
    ADESettingsPage(title: "Settings", maxWidth: workChatReadableWidth, backdrop: .subtle) {
      HStack(spacing: 16) {
        CtoAvatarView(look: live.look, state: live.avatarState, size: 64, motion: .lazy)
          .background { CtoAvatarHalo(color: live.look.ctoAccent, diameter: 140) }
        VStack(alignment: .leading, spacing: 4) {
          Text(live.name)
            .font(.system(.title3, design: .rounded).weight(.bold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(modelLine)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard(padding: 18, radius: 20)

      VStack(alignment: .leading, spacing: 4) {
        ADESettingsSidebarGroupLabel(text: "Identity")
        ADESettingsRows {
          row(.look, section: .look, value: CtoResolvedLook(live.look).shape.label)
          row(.instructions, section: .instructions, value: nil)
        }
      }

      VStack(alignment: .leading, spacing: 4) {
        ADESettingsSidebarGroupLabel(text: "Intelligence")
        ADESettingsRows {
          row(.brain, section: .brain, value: shortModel)
          row(.memory, section: .memory, value: notesValue)
          row(.routines, section: .routines, value: routinesValue)
        }
      }
    }
  }

  private var currentModelId: String {
    store.ctoSession?.modelId ?? store.ctoSession?.model
      ?? store.identity?.modelPreferences?.modelId ?? store.identity?.modelPreferences?.model ?? ""
  }

  private var shortModel: String? {
    currentModelId.isEmpty ? nil : prettyWorkChatModelName(currentModelId)
  }

  private var modelLine: String {
    guard let model = shortModel else { return "No model yet" }
    return model
  }

  private var notesValue: String? {
    let count = store.memory?.noteLines.count ?? 0
    return count == 0 ? nil : "\(count) \(count == 1 ? "note" : "notes")"
  }

  private var routinesValue: String? {
    let on = store.upcomingRoutines.filter { !ctoRoutineRowPaused($0) }.count
    return on == 0 ? nil : "\(on) on"
  }

  @ViewBuilder
  private func row(_ route: CtoSettingsRoute, section: ScoutSettingsSection, value: String?) -> some View {
    let title = section.title
    let content = HStack(spacing: 12) {
      ADESettingsIconTile(symbol: section.symbol, tint: section.tint, size: 36, solid: true)
      Text(title)
        .font(.body.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .layoutPriority(1)
      Spacer(minLength: 0)
      if let value {
        Text(value)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.trailing)
          .fixedSize(horizontal: false, vertical: true)
      }
      ADESettingsChevron()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .contentShape(Rectangle())
    if let navigate {
      Button { navigate(route) } label: { content }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityIdentifier("Cto.Settings.\(title)")
    } else {
      NavigationLink(value: route) { content }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityIdentifier("Cto.Settings.\(title)")
    }
  }
}

// MARK: - Look

struct CtoLookPage: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel

  @State private var previewState: CtoAvatarState = .idle
  @State private var previewToken = 0
  @State private var nameDraft = ""
  @State private var hexDraft = ""
  @FocusState private var nameFocused: Bool

  @ObservedObject private var bots = BotsStore.shared
  /// The project CTO's registry record, when it has one: then it has an
  /// animal look, and the page offers the animals.
  private var ctoBot: BotSummary? { SyncService.shared?.activeProjectCtoBotId.flatMap { bots.bot($0) } }

  private var look: CtoResolvedLook { CtoResolvedLook(live.look) }
  /// An animal CTO shows no colour: the page keeps the neutral default.
  private var accent: Color { ctoBot != nil ? CtoResolvedLook(.default).color : look.color }
  private let tileColumns = [GridItem(.adaptive(minimum: 72, maximum: 96), spacing: 10)]

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        preview
        CtoSectionTitle(title: "Name")
        TextField("Name", text: $nameDraft, prompt: Text("Name").foregroundStyle(ADEColor.textSecondary))
          .font(.body)
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.words)
          .submitLabel(.done)
          .focused($nameFocused)
          .onSubmit { saveName() }
          .padding(.horizontal, ADEKit.inset)
          .frame(minHeight: 48)
          .adeKitCard(padding: nil)
          .accessibilityLabel("Name")

        if let animal = ctoBot {
          // An animal look: the scout picker, not the shape, eyes and energy.
          BotLookPicker(look: Binding(get: { animal.look }, set: { next in Task { await saveAnimal(next) } }))
        } else {
          CtoSectionTitle(title: "Shape")
          LazyVGrid(columns: tileColumns, spacing: 10) {
            ForEach(CtoAvatarShape.allCases) { shape in
              tile(selected: look.shape == shape, label: shape.label) {
                CtoAvatarView(look: lookWith(shape: shape), state: .idle, size: 46, motion: .still)
              } action: { change { $0.shape = shape } }
            }
          }

          CtoSectionTitle(title: "Colour")
          LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 5), spacing: 12) {
            ForEach(ctoAvatarSwatches) { swatch in
              Button {
                change { $0.hex = swatch.hex }
              } label: {
                Circle()
                  .fill(ctoColor(hex: swatch.hex))
                  .frame(width: 34, height: 34)
                  .overlay(
                    Circle().strokeBorder(ADEColor.textPrimary.opacity(look.hex == swatch.hex ? 0.9 : 0), lineWidth: 2).padding(-4)
                  )
                  .frame(maxWidth: .infinity, minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityLabel(swatch.name)
              .accessibilityAddTraits(look.hex == swatch.hex ? .isSelected : [])
            }
          }
          HStack(spacing: 10) {
            Circle().fill(ctoColor(hex: ctoNormalizedHex(hexDraft) ?? look.hex)).frame(width: 22, height: 22)
            TextField("#7c9cff", text: $hexDraft, prompt: Text("#7c9cff").foregroundStyle(ADEColor.textSecondary))
              .font(.body.monospaced())
              .foregroundStyle(ADEColor.textPrimary)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .submitLabel(.done)
              .onSubmit { saveHex() }
              .accessibilityLabel("Custom colour")
          }
          .padding(.horizontal, ADEKit.inset)
          .frame(minHeight: 48)
          .adeKitCard(padding: nil)
          .padding(.top, 10)

          CtoSectionTitle(title: "Eyes")
          LazyVGrid(columns: tileColumns, spacing: 10) {
            ForEach(CtoAvatarEyes.allCases) { eyes in
              tile(selected: look.eyes == eyes, label: eyes.label) {
                CtoAvatarView(look: lookWith(eyes: eyes), state: .idle, size: 46, motion: .still)
              } action: { change { $0.eyes = eyes } }
            }
          }

          CtoSectionTitle(title: "Energy")
          Picker("Energy", selection: Binding(get: { look.energy }, set: { value in change { $0.energy = value } })) {
            ForEach(CtoAvatarEnergy.allCases) { energy in Text(energy.label).tag(energy) }
          }
          .pickerStyle(.segmented)
        }

        CtoSectionTitle(title: "Personality")
        ADESettingsRows {
          ForEach(CtoPersonality.allCases) { personality in
            personalityRow(personality)
          }
        }
      }
      .ctoReadingColumn()
      .padding(.horizontal, 20)
      .padding(.bottom, 44)
    }
    .scrollDismissesKeyboard(.interactively)
    .adeAtmosphericBackground(.subtle, accent: ctoBot?.look.tintColor ?? accent)
    .ctoSettingsPage(title: "Look", store: store)
    .environment(\.ctoBotAvatar, ctoBot.map {
      CtoBotAvatarContext(look: $0.look, cloudHome: $0.home?.isCloud == true, homeOffline: SyncService.shared?.ctoHomeIsOffline == true)
    })
    .onAppear {
      nameDraft = store.identity?.name ?? live.name
      hexDraft = look.hex
    }
    .onChange(of: nameFocused) { _, focused in if !focused { saveName() } }
    .onDisappear { saveName() }
  }

  private var preview: some View {
    VStack(spacing: 12) {
      CtoAvatarView(look: live.look, state: previewState, size: 132, motion: .live, label: "\(live.name), \(previewState.label.lowercased())", blips: false)
        .id(previewToken)
        .background { CtoAvatarHalo(color: ctoBot?.look.tintColor ?? accent, diameter: 264) }
        .frame(height: 170)
      ScrollView(.horizontal) {
        HStack(spacing: 6) {
          ForEach(CtoAvatarState.allCases) { state in
            Button {
              previewState = state
              previewToken += 1
            } label: {
              Text(state.label)
                .font(.footnote.weight(.medium))
                .foregroundStyle(previewState == state ? ADEColor.textPrimary : ADEColor.textSecondary)
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(previewState == state ? accent.opacity(0.12) : ADEKit.surface, in: Capsule())
                .overlay(ADEKitRim(shape: Capsule(), tint: previewState == state ? accent : nil))
                .frame(minHeight: 44)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(previewState == state ? .isSelected : [])
          }
        }
        .padding(.horizontal, 20)
      }
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      .defaultScrollAnchor(.center, for: .alignment)
      .padding(.horizontal, -20)
    }
    .frame(maxWidth: .infinity)
    .padding(.top, 8)
  }

  private func tile<Content: View>(selected: Bool, label: String, @ViewBuilder content: () -> Content, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      VStack(spacing: 6) {
        content()
          .frame(width: 62, height: 62)
          .background {
            if selected {
              CtoAvatarHalo(color: accent, diameter: 82)
              Circle().strokeBorder(accent, lineWidth: 1.5)
            }
          }
        Text(label)
          .font(.caption.weight(.medium))
          .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(label)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  /// A new animal or colour: the registry record (every client draws it from
  /// there), then the CTO's old avatar for clients that read only that.
  @MainActor
  private func saveAnimal(_ next: BotLook) async {
    guard var record = ctoBot?.record, record.look != next else { return }
    record.look = next
    do {
      try await bots.write(BotRegistryWrite(part: .bot, botId: record.id, value: record.json))
    } catch {
      return
    }
    var patch = CtoIdentityPatch()
    patch.avatar = BotRegistry.legacyAvatar(for: next, base: live.look)
    await store.updateIdentity(patch)
  }

  private func personalityRow(_ personality: CtoPersonality) -> some View {
    let selected = CtoPersonality(raw: store.identity?.personality) == personality
    return Button {
      guard !selected else { return }
      var patch = CtoIdentityPatch()
      patch.personality = personality.rawValue
      Task { await store.updateIdentity(patch) }
    } label: {
      HStack(alignment: .top, spacing: 12) {
        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
          .font(.system(size: 18))
          .foregroundStyle(selected ? accent : ADEColor.textSecondary)
          .frame(width: 36, height: 36)
          .background(selected ? accent.opacity(0.10) : .clear, in: Circle())
        VStack(alignment: .leading, spacing: 3) {
          Text(personality.title)
            .font(.body.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
          Text("“\(personality.example)”")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 12)
      .background(selected ? accent.opacity(0.06) : Color.clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .accessibilityLabel("\(personality.title). \(personality.example)")
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func lookWith(shape: CtoAvatarShape? = nil, eyes: CtoAvatarEyes? = nil) -> CtoAvatarLook {
    var next = look
    if let shape { next.shape = shape }
    if let eyes { next.eyes = eyes }
    return next.look
  }

  private func change(_ edit: (inout CtoResolvedLook) -> Void) {
    var next = look
    edit(&next)
    guard next != look else { return }
    ADEHaptics.light()
    live.look = next.look
    hexDraft = next.hex
    var patch = CtoIdentityPatch()
    patch.avatar = next.look
    Task { await store.updateIdentity(patch) }
  }

  private func saveHex() {
    guard let hex = ctoNormalizedHex(hexDraft) else {
      hexDraft = look.hex
      return
    }
    change { $0.hex = hex }
  }

  private func saveName() {
    let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      nameDraft = store.identity?.name ?? live.name
      return
    }
    guard trimmed != store.identity?.name else { return }
    live.name = trimmed
    var patch = CtoIdentityPatch()
    patch.name = trimmed
    Task { await store.updateIdentity(patch) }
  }
}

// MARK: - Memory

struct CtoMemoryPage: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        if let memory = store.memory {
          // An older host sends no rules and refuses scope "rules": no editor.
          if memory.rules != nil || memory.rulesHash != nil {
            CtoSectionTitle(title: "Rules") {
              Text("Yours and the CTO's, followed every turn")
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            CtoNotesEditor(
              store: store,
              scope: .rules,
              text: memory.rules ?? "",
              hash: memory.rulesHash,
              limit: memory.rulesLimitBytes ?? ctoRulesMaxBytes,
              placeholder: "- Ask before landing a PR — merges to main deploy at once.\n- Use opus for reviews — it catches more than the default.",
              accent: ADEColor.accentText
            )
          }
          if store.canEditSkills || !(memory.skills ?? []).isEmpty {
            CtoSectionTitle(title: "Skills", count: memory.skills?.count) {
              Text("One how-to per kind of task")
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            CtoSkillsList(store: store, skills: memory.skills ?? [], accent: ADEColor.accentText)
              .padding(.horizontal, ADEKit.inset)
              .adeKitCard(padding: nil)
          }
          CtoSectionTitle(title: "Project notes")
          CtoNotesEditor(
            store: store,
            scope: .project,
            text: memory.memory,
            hash: memory.memoryHash,
            limit: memory.memoryLimitBytes ?? 4096,
            overflowMovesOut: memory.notesOverflowArchives == true,
            placeholder: "- Deploys go through the release lane",
            accent: ADEColor.accentText
          )
          CtoSectionTitle(title: "About you")
          CtoNotesEditor(
            store: store,
            scope: .user,
            text: memory.userNotes ?? "",
            hash: memory.userNotesHash,
            limit: memory.userNotesLimitBytes ?? 2048,
            placeholder: "- Prefers short answers",
            accent: ADEColor.accentText
          )
          CtoSectionTitle(title: "Open work")
          CtoOpenWorkList(store: store, accent: ADEColor.accentText)
            .padding(.horizontal, ADEKit.inset)
            .adeKitCard(padding: nil)
          if store.canReadArchive {
            CtoSectionTitle(title: "Archive")
            CtoArchiveSection(store: store, accent: live.look.ctoAccent)
          }
        } else if store.memoryError == nil {
          ADELoadingStateView(title: "Loading memory…")
            .adeKitCard(padding: nil)
            .padding(.top, 16)
        }
        if let error = store.memoryError {
          ADENoticeCard(
            title: "Couldn't load memory", message: error,
            icon: "exclamationmark.triangle", tint: ADEColor.danger,
            actionTitle: "Try again", action: { Task { await store.loadMemory() } }
          )
          .padding(.top, 16)
        }
      }
      .ctoReadingColumn()
      .padding(.horizontal, 20)
      .padding(.bottom, 44)
    }
    .scrollDismissesKeyboard(.interactively)
    .adeAtmosphericBackground(.subtle)
    .ctoSettingsPage(title: "Memory", store: store)
    .task {
      guard !store.isFixture else { return }
      await store.loadMemory()
    }
  }
}

/// Settings › Memory › Archive (desktop `CtoArchiveList`): what left the
/// notes, facts from past turns, read discoveries and story versions. A note,
/// fact or discovery can be pinned again; a story version opens in full.
struct CtoArchiveSection<Host: CtoMemoryHost>: View {
  @ObservedObject var store: Host
  let accent: Color

  @State private var expanded: [Int: String] = [:]

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 4) {
        Image(systemName: "magnifyingglass")
          .font(.body.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 36, height: 36)
          .accessibilityHidden(true)
        TextField("Search the archive", text: $store.archiveQuery, prompt: Text("Search the archive").foregroundStyle(ADEColor.textSecondary))
          .font(.body)
          .foregroundStyle(ADEColor.textPrimary)
          .submitLabel(.search)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
          .accessibilityLabel("Search the archive")
        if !store.archiveQuery.isEmpty {
          Button { store.archiveQuery = "" } label: {
            Image(systemName: "xmark.circle.fill")
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 44, height: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Clear search")
        }
      }
      .padding(.horizontal, 8)
      .frame(minHeight: 48)
      .adeKitCard(padding: nil)

      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(CtoStore.ArchiveFilter.allCases) { filter in
            filterChip(filter)
          }
        }
      }

      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)

      if let error = store.archiveError {
        ADENoticeCard(
          title: "Couldn't update the archive", message: error,
          icon: "exclamationmark.triangle", tint: ADEColor.danger,
          actionTitle: "Reload", action: { Task { await store.loadArchive(more: false) } }
        )
      }
      if let page = store.archive, !page.entries.isEmpty && page.available {
        ADESettingsRows {
          ForEach(page.entries) { entry in
            row(entry)
              .padding(.horizontal, ADEKit.inset)
          }
        }
        if page.nextBefore != nil {
          Button(store.archiveLoadingMore ? "Loading…" : "Show older") {
            Task { await store.loadArchive(more: true) }
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(store.archiveLoadingMore || store.archivePageKey != store.archiveRequestKey)
          .frame(maxWidth: .infinity, minHeight: 44)
        }
      } else if store.archiveError == nil {
        if let page = store.archive, store.archivePageKey == store.archiveRequestKey {
          emptyArchive(available: page.available)
        } else {
          ADELoadingStateView(title: "Loading archive…")
            .adeKitCard(padding: nil)
        }
      }
    }
    .task(id: "\(store.archiveHomeKey)|\(store.archiveFilter.rawValue)|\(store.archiveQuery)|\(store.memory?.memoryHash ?? "")|\(store.memory?.userNotesHash ?? "")") {
      // A beat after typing stops; a filter or a notes change reads at once.
      if !store.archiveQuery.isEmpty { try? await Task.sleep(nanoseconds: 250_000_000) }
      guard !Task.isCancelled else { return }
      await store.loadArchive(more: false)
    }
  }

  @ViewBuilder
  private func emptyArchive(available: Bool) -> some View {
    if !available {
      ADEEmptyStateView(
        symbol: "archivebox", title: "No archive on this machine",
        message: "This computer doesn't provide a memory archive.", tint: accent
      )
    } else if !store.archiveQuery.isEmpty || store.archiveFilter != .all {
      ADEEmptyStateView(
        symbol: "magnifyingglass", title: "No matches",
        message: "Try another search or check all categories.", tint: accent
      ) {
        Button("Show all") {
          store.archiveQuery = ""
          store.archiveFilter = .all
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
      }
    } else {
      ADEEmptyStateView(
        symbol: "archivebox", title: "Nothing archived yet",
        message: "Older notes, facts and story versions will appear here.", tint: accent
      )
    }
  }

  private func count(_ filter: CtoStore.ArchiveFilter) -> Int {
    guard let counts = store.archive?.counts else { return 0 }
    let kinds = filter.kinds.isEmpty ? Array(counts.keys) : filter.kinds
    return kinds.reduce(0) { $0 + (counts[$1] ?? 0) }
  }

  private func filterChip(_ filter: CtoStore.ArchiveFilter) -> some View {
    let selected = store.archiveFilter == filter
    let total = count(filter)
    return Button {
      store.archiveFilter = filter
    } label: {
      HStack(spacing: 4) {
        Text(filter.label)
        if total > 0 {
          Text("\(total)")
            .monospacedDigit()
            .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
        }
      }
      .font(.footnote.weight(selected ? .semibold : .regular))
      .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
      .padding(.horizontal, 12)
      .frame(minHeight: 36)
      .background(selected ? accent.opacity(0.10) : ADEKit.surface, in: Capsule())
      .overlay(ADEKitRim(shape: Capsule(), tint: selected ? accent : nil))
      .frame(minHeight: 44)
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func row(_ entry: CtoArchiveEntry) -> some View {
    let full = expanded[entry.id]
    let busy = store.busyIds.contains("archive:\(entry.id)")
    return HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 3) {
        Text(entry.kindLabel.uppercased())
          .font(.caption2.weight(.semibold))
          .tracking(0.6)
          .foregroundStyle(entry.kind == "decision" ? ADEColor.accentText : ADEColor.textSecondary)
        Text(full ?? entry.text)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(full == nil ? (entry.isStory ? 2 : 4) : nil)
          .fixedSize(horizontal: false, vertical: true)
        let meta = [entry.sourceLine, ctoArchiveDate(entry.sourceAt ?? entry.archivedAt)]
          .filter { !$0.isEmpty }
          .joined(separator: " · ")
        if !meta.isEmpty {
          Text(meta)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      Spacer(minLength: 6)
      if !entry.isStory && store.canRecallArchive {
        Button {
          Task { await store.recallArchived(entry) }
        } label: {
          Image(systemName: "pin")
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(ADEColor.accentText)
            .frame(width: 36, height: 36)
            .background(accent.opacity(0.08), in: Circle())
            .adeTapTarget(visual: 36)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel("Pin to the notes")
      }
    }
    .padding(.vertical, 10)
    .contentShape(Rectangle())
    .accessibilityAddTraits(entry.isStory ? .isButton : [])
    .onTapGesture {
      guard entry.isStory else { return }
      if expanded[entry.id] != nil {
        expanded[entry.id] = nil
      } else {
        Task { expanded[entry.id] = await store.fullArchiveText(entry) }
      }
    }
  }
}

/// "Nov 16" (this year) or "Nov 16, 2025".
func ctoArchiveDate(_ iso: String?) -> String {
  guard let iso, let date = BotRegistry.parseISODate(iso) else { return "" }
  let sameYear = Calendar.current.isDate(date, equalTo: Date(), toGranularity: .year)
  return date.formatted(sameYear ? .dateTime.month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
}

extension ISO8601DateFormatter {
  @MainActor static let ctoArchive: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
}

/// Puts the edit made from `base` to `draft` onto `host`, the text the host
/// kept of `base` (desktop `rebaseDraft` in `ctoSettingsUi.tsx`). The edited
/// lines, with their line breaks, must still be whole at the end or the start
/// of `host`, so the edit never joins a line the host changed. Nil otherwise.
func ctoRebaseDraft(base: String, draft: String, host: String) -> String? {
  if host == base { return draft }
  let b = Array(base.utf16), d = Array(draft.utf16), h = Array(host.utf16)
  let newline: UInt16 = 10
  let maxCount = min(b.count, d.count)
  var start = 0
  while start < maxCount && b[start] == d[start] { start += 1 }
  var end = 0
  while end < maxCount - start && b[b.count - 1 - end] == d[d.count - 1 - end] { end += 1 }
  // The edit, widened to whole lines of `base`: b[from..<to].
  var from = start
  while from > 0 && b[from - 1] != newline { from -= 1 }
  var to = b.count - end
  while to < b.count && b[to] != newline { to += 1 }
  let tail = Array(b[to...])
  let replacement = Array(d[from..<(d.count - tail.count)])
  // The lines from the edit on, at the end of `host` and starting a line there.
  let at = h.count - (b.count - from)
  if at >= 0 && h[at...].elementsEqual(b[from...]) && (at == 0 || h[at - 1] == newline) {
    return String(decoding: Array(h[..<at]) + replacement + tail, as: UTF16.self)
  }
  // The lines up to the end of the edit, at the start of `host` and ending a line there.
  if h.count >= to && h[..<to].elementsEqual(b[..<to]) && (to == h.count || h[to] == newline) {
    return String(decoding: Array(b[..<from]) + replacement + Array(h[to...]), as: UTF16.self)
  }
  return nil
}

/// A notes file (or the rules) in the shared autosaving editor. Over the cap
/// it still saves when the host makes room (`overflowMovesOut`): the oldest
/// notes move to the archive and the field shows what was kept.
struct CtoNotesEditor<Host: CtoMemoryHost>: View {
  @ObservedObject var store: Host
  let scope: CtoStore.NotesScope
  let text: String
  let hash: String?
  let limit: Int
  var overflowMovesOut = false
  let placeholder: String
  let accent: Color

  var body: some View {
    let store = store, scope = scope
    CtoTextFileEditor(
      text: text,
      hash: hash,
      limit: limit,
      placeholder: placeholder,
      accent: accent,
      minHeight: scope == .user ? 130 : (scope == .rules ? 150 : 200),
      accessibilityLabel: scope == .project ? "Project notes" : (scope == .rules ? "Rules" : "About you"),
      canEdit: store.canEditNotes,
      overflowMovesOut: overflowMovesOut,
      save: { text, baseHash in await store.saveNotes(scope, text: text, baseHash: baseHash) },
      saved: {
        guard let memory = store.memory else { return nil }
        return (CtoNotesFile.text(of: scope, in: memory), CtoNotesFile.hash(of: scope, in: memory))
      },
      reload: {
        guard await store.loadMemory(), let memory = store.memory else { return nil }
        return (CtoNotesFile.text(of: scope, in: memory), CtoNotesFile.hash(of: scope, in: memory))
      },
      onSaved: { store.noteSaved() }
    )
  }
}

/// Which text and hash of the memory a notes scope edits.
enum CtoNotesFile {
  static func text(of scope: CtoStore.NotesScope, in memory: CtoMemory) -> String {
    switch scope {
    case .project: return memory.memory
    case .user: return memory.userNotes ?? ""
    case .rules: return memory.rules ?? ""
    }
  }

  static func hash(of scope: CtoStore.NotesScope, in memory: CtoMemory?) -> String? {
    switch scope {
    case .project: return memory?.memoryHash
    case .user: return memory?.userNotesHash
    case .rules: return memory?.rulesHash
    }
  }
}

// MARK: - Routines

struct CtoRoutinesPage: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel
  var closeSettings: (() -> Void)? = nil

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        let upcoming = store.upcomingRoutines
        if !store.routinesLoaded {
          ADELoadingStateView(title: "Loading routines…")
            .adeKitCard(padding: nil)
            .padding(.top, 16)
        } else if upcoming.isEmpty && store.finishedRoutines.isEmpty {
          ADEEmptyStateView(
            symbol: "calendar.badge.clock", title: "Nothing scheduled",
            message: "Ask \(live.name) in chat to check in later or repeat a task.",
            tint: live.look.ctoAccent
          ) {
            if let closeSettings, !live.asleep {
              Button(action: closeSettings) {
                Label("Back to chat", systemImage: "bubble.left").frame(minHeight: 44)
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
            }
          }
          .padding(.top, 16)
        } else {
          CtoSectionTitle(title: "Routines", count: upcoming.count) {
            Text("Ask in chat to add one")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          CtoRoutineList(store: store, accent: ADEColor.accentText, detailed: true, name: live.name)
            .padding(.horizontal, ADEKit.inset)
            .adeKitCard(padding: nil)
        }
      }
      .ctoReadingColumn()
      .padding(.horizontal, 20)
      .padding(.bottom, 44)
    }
    .adeAtmosphericBackground(.subtle)
    .ctoSettingsPage(title: "Routines", store: store)
    .refreshable { await store.loadRoutines(includeTerminal: true) }
    .task {
      guard !store.isFixture else { return }
      await store.loadRoutines(includeTerminal: true)
    }
  }
}

// MARK: - Instructions

struct CtoInstructionsPage: View {
  @ObservedObject var store: CtoStore
  @ObservedObject var live: CtoLiveModel

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        CtoSectionTitle(title: "Standing instructions") {
          Text("Read on every turn")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        let store = store
        CtoInstructionsEditor(
          source: store.identity?.systemPromptExtension ?? "",
          placeholder: "Always open PRs as drafts.",
          minHeight: 260
        ) { text in
          var patch = CtoIdentityPatch()
          patch.systemPromptExtension = text
          return await store.updateIdentity(patch)
        }
        .adeKitCard(padding: nil)
      }
      .ctoReadingColumn()
      .padding(.horizontal, 20)
      .padding(.bottom, 44)
    }
    .scrollDismissesKeyboard(.interactively)
    .adeAtmosphericBackground(.subtle)
    .ctoSettingsPage(title: "Instructions", store: store)
  }
}

/// The standing instructions field (CTO and scouts): saves a beat after the
/// last keystroke, and on leaving inside that beat. `source` is the saved
/// text, nil until it is read; the field fills from it once.
struct CtoInstructionsEditor: View {
  let source: String?
  let placeholder: String
  var minHeight: CGFloat = 220
  /// Writes the trimmed text; true when it saved.
  let save: (String) async -> Bool

  @State private var draft = ""
  @State private var hydrated = false
  @State private var dirty = false

  var body: some View {
    ZStack(alignment: .topLeading) {
      if draft.isEmpty {
        Text(placeholder)
          .font(.body)
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 13)
          .padding(.vertical, 16)
          .allowsHitTesting(false)
      }
      TextEditor(text: $draft)
        .font(.body)
        .foregroundStyle(ADEColor.textPrimary)
        .scrollContentBackground(.hidden)
        .padding(8)
        .frame(minHeight: minHeight)
        .accessibilityLabel("Standing instructions")
    }
    .disabled(source == nil)
    .onAppear(perform: hydrate)
    .onChange(of: source) { _, _ in hydrate() }
    .onChange(of: draft) { _, next in
      if hydrated, next != (source ?? "") { dirty = true }
    }
    .onDisappear {
      // Leaving inside the save delay cancels it: save what is left now.
      guard dirty else { return }
      let save = save, text = Self.clean(draft)
      Task { _ = await save(text) }
    }
    .task(id: draft) {
      guard dirty else { return }
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      guard !Task.isCancelled else { return }
      let sent = draft
      // Keystrokes during the save keep it dirty for the next one.
      if await save(Self.clean(sent)), draft == sent { dirty = false }
    }
  }

  private func hydrate() {
    guard !hydrated, let source else { return }
    hydrated = true
    draft = source
  }

  private static func clean(_ text: String) -> String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
