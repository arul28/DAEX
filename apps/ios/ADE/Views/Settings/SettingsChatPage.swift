import Speech
import SwiftUI

/// Settings › Chat: the chat settings that live on the connected machine, in
/// the desktop Chat tab's order (`ChatSection.tsx`): Speed & spend, Composer,
/// Next prompt, Smart decisions, Agents and Claude mods, then Scheduled work. Fast mode is
/// the account's; the rest is the active project's `.ade/local.yaml` on that
/// machine, read with `projectConfig.get` and written with `ai.updateConfig`
/// like the desktop, so a change here shows there. The transcript and
/// composer looks are how the desktop draws, so they stay on the desktop.
/// Dictation is this phone's own and shows connected or not.
struct SettingsChatPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  /// What this page last read, kept in `ScreenMemory` per computer and
  /// project, so its switches open in place.
  private struct Known {
    var fastModeEnabled: Bool?
    var config: SettingsProjectChatConfig?
    var zen: String?
  }

  /// The account's Fast permission, read over the sync host. Nil until it was
  /// read once: the switch keeps its place, but shows no answer it could
  /// have to take back.
  @State private var fastModeEnabled: Bool?
  /// Orders the switch's writes and reads: an older read or a failed write must
  /// not overwrite what the person chose last.
  @State private var fastModeWriteGeneration = 0
  @State private var fastModeSaving = false

  @State private var config: SettingsProjectChatConfig?
  @State private var configError: String?
  /// The `ai.chat` keys with a save out: the `SettingsChatKey` raw values and
  /// `modelHintKey`.
  @State private var savingKeys: Set<String> = []
  /// What turning the model hint back on restores.
  @State private var lastHintMode: SettingsModelHintMode = .modelAndEffort
  /// The machine's OpenCode Zen sign-in; nil hides Smart decisions, as on the desktop.
  @State private var zen: String?
  /// The computer and project the values were read from (`settingsScope`), so
  /// another project's switches never show, or save, under this one.
  @State private var loadedScope: String
  @State private var toast: ADEToastMessage?

  init(syncService: SyncService) {
    self.syncService = syncService
    let scope = syncService.settingsScope
    let known = Self.known(scope)
    _loadedScope = State(initialValue: scope)
    _fastModeEnabled = State(initialValue: known.fastModeEnabled)
    _config = State(initialValue: known.config)
    _zen = State(initialValue: known.zen)
    if let mode = known.config?.modelHintMode, mode != .off { _lastHintMode = State(initialValue: mode) }
  }

  private static func known(_ scope: String) -> Known {
    ScreenMemory.shared.value("settings-chat", scope: scope) ?? Known()
  }

  private func remember() {
    guard loadedScope == syncService.settingsScope else { return }
    ScreenMemory.shared.store(
      Known(fastModeEnabled: fastModeEnabled, config: config, zen: zen),
      "settings-chat",
      scope: loadedScope
    )
  }

  /// For drawing: a link that only dials again after a return to the app
  /// keeps the page as it was.
  private var showsConnected: Bool { syncService.presentedLink.showsLive }
  private var connected: Bool { syncService.connectionState == .connected }
  private var machine: String { syncService.machineDisplayName }
  private var projectName: String { syncService.activeProject?.displayName ?? "this project" }
  private var supportsProjectConfig: Bool {
    syncService.supportsRemoteAction("projectConfig.get") && syncService.supportsRemoteAction("ai.updateConfig")
  }

  var body: some View {
    ADESettingsPage(route: .chat) {
      if SpeechDictationService.isAvailable {
        SettingsDictationSection()
      }
      if !showsConnected {
        ADESettingsNotice(message: SettingsPageCopy.connectMachine)
      } else {
        speedSection
        projectSections
      }
    }
    .adeToast($toast)
    .task(id: "\(connected):\(syncService.activeProjectId ?? "-")") {
      guard connected else { return }
      let scope = syncService.settingsScope
      if loadedScope != scope {
        let known = Self.known(scope)
        fastModeEnabled = known.fastModeEnabled
        config = known.config
        zen = known.zen
        configError = nil
        loadedScope = scope
      }
      await load()
      remember()
    }
    .onDisappear { remember() }
  }

  // MARK: - Speed & spend

  private var speedSection: some View {
    ADESettingsSection("Speed & spend", hint: "The paid faster tier. Saved to your account, so every computer follows it.", symbol: "bolt.fill", tint: .amber) {
      if syncService.supportsRemoteAction("chat.setFastModeEnabled") {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Allow Fast mode",
            hint: "About 2× cost (Ultrafast up to 8×). Chats start at Standard; turn Fast on per chat.",
            isOn: Binding(get: { fastModeEnabled ?? false }, set: { setFastMode($0) }),
            tint: ADEColor.warning,
            disabled: fastModeSaving || fastModeEnabled == nil
          )
        }
      } else {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      }
    }
  }

  private func setFastMode(_ next: Bool) {
    guard !fastModeSaving else { return }
    fastModeWriteGeneration += 1
    let generation = fastModeWriteGeneration
    fastModeEnabled = next
    fastModeSaving = true
    Task {
      do {
        try await syncService.setFastModeEnabled(next)
      } catch {
        if generation == fastModeWriteGeneration {
          fastModeEnabled = !next
          toast = ADEToastMessage(text: "Couldn't change Fast mode", kind: .failure, detail: SyncUserFacingError.message(for: error))
        }
      }
      if generation == fastModeWriteGeneration {
        fastModeSaving = false
      }
    }
  }

  // MARK: - Project settings

  @ViewBuilder
  private var projectSections: some View {
    if syncService.activeProjectId == nil {
      ADESettingsSection("Agent behavior", hint: "Saved in each project.", symbol: "sparkles", tint: .violet) {
        // What lives here, dimmed, so the page says what opening a project
        // gives instead of only that it is needed.
        VStack(alignment: .leading, spacing: 0) {
          ADESettingsRows {
            ForEach(SettingsChatTopic.allCases, id: \.self) { topic in
              ADESettingsRow(topic.title, hint: topic.preview, symbol: topic.symbol, tint: topic.tint)
            }
          }
          .opacity(0.5)
          .allowsHitTesting(false)
          Label(SettingsPageCopy.openProject, systemImage: "info.circle.fill")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 4)
            .padding(.top, 10)
        }
      }
    } else if !supportsProjectConfig {
      ADESettingsSection("Agent behavior", symbol: "sparkles", tint: .violet) {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      }
    } else if let config {
      composerSection
      nextPromptSection
      if zen != nil {
        smartDecisionsSection(config)
      }
      agentsSection
      claudeModsSection
      scheduledWorkSection
    } else if let configError {
      ADESettingsSection("Agent behavior", symbol: "sparkles", tint: .violet) {
        ADESettingsNotice(
          message: "Couldn't read the chat settings on \(machine). \(configError)",
          actionTitle: "Try again",
          action: { Task { await loadProjectConfig() } }
        )
      }
    } else {
      ADESettingsSection("Agent behavior", symbol: "sparkles", tint: .violet) {
        ADESettingsRows {
          ADESettingsLoadingRow()
        }
      }
    }
  }

  /// The desktop's Composer section (`LaunchPromptSection.tsx`): only its
  /// account-wide key. The phone's own composer sends with its button, so
  /// the hint says where the switch acts.
  private var composerSection: some View {
    let sendOnEnter = config?.isOn(.sendOnEnter) ?? SettingsChatKey.sendOnEnter.defaultOn
    return ADESettingsSection(
      SettingsChatTopic.composer.title,
      hint: "How the prompt box sends on your computers.",
      symbol: SettingsChatTopic.composer.symbol,
      tint: SettingsChatTopic.composer.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Send with Enter",
          hint: sendOnEnter
            ? "Shift+Enter adds a line. Also on a hardware keyboard."
            : "Enter adds a line. ⌘Enter or Ctrl+Enter sends.",
          key: .sendOnEnter
        )
      }
    }
  }

  /// The desktop's Agents section (`ChatAgentsSection.tsx`).
  private var agentsSection: some View {
    ADESettingsSection(
      SettingsChatTopic.agents.title,
      hint: "What agents can use in this project's chats.",
      symbol: SettingsChatTopic.agents.symbol,
      tint: SettingsChatTopic.agents.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Let agents ask you questions",
          hint: "Off, Claude and Codex need your approval before they can show a question.",
          key: .autoAllowAskUser
        )
        toggleRow(
          "Use your Pi extensions",
          hint: "In Pi chats with full access. Off, they run with Pi's built-in tools only.",
          key: .piExtensionsEnabled
        )
      }
    }
  }

  private var nextPromptSection: some View {
    ADESettingsSection(
      SettingsChatTopic.nextPrompt.title,
      hint: "A guess at your next message in an empty prompt box. Saved in \(projectName) on \(machine).",
      symbol: SettingsChatTopic.nextPrompt.symbol,
      tint: SettingsChatTopic.nextPrompt.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Suggest the next prompt in Codex chats",
          hint: "One short call on Codex's small model per finished turn.",
          key: .codexPromptSuggestionsEnabled
        )
        toggleRow(
          "Suggest the next prompt in Claude and other chats",
          hint: "Uses Claude Code's native suggestion or a short small-model call per finished turn.",
          key: .promptSuggestionsEnabled
        )
      }
    }
  }

  private func smartDecisionsSection(_ config: SettingsProjectChatConfig) -> some View {
    ADESettingsSection(
      SettingsChatTopic.smartDecisions.title,
      hint: "Quick calls \(Brand.name) makes about your chats and prompts.",
      symbol: SettingsChatTopic.smartDecisions.symbol,
      tint: SettingsChatTopic.smartDecisions.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Smart decisions (Jev)",
          hint: "\(Brand.name) asks the small Jev model quick questions, like whether a finished turn asked you something. It's free through OpenCode. When Jev can't answer, \(Brand.name)'s built-in rules decide.",
          key: .smartDecisionsEnabled
        )
      }
      if config.isOn(.smartDecisionsEnabled) {
        ADESettingsRows {
          toggleRow(
            "Waiting on you",
            hint: "Whether a chat's last reply asked you something, or an agent CLI is waiting for your input.",
            key: .smartChatStatusEnabled
          )
          if config.isOn(.smartChatStatusEnabled) {
            toggleRow(
              "Also check plain terminals",
              hint: "Like an install script asking [y/N]. Their last screen is sent with secrets removed, at most 4 KB.",
              key: .smartPlainTerminalsEnabled
            )
          }
          toggleRow(
            "Settle finished chats",
            hint: "Suggests settling a chat that has sat idle for 3 hours when its last turn reads as done.",
            key: .smartSettleNudgeEnabled
          )
          modelHintRows(config)
          toggleRow(
            "⌘K suggestions",
            hint: "Puts the command that fits what you type at the top of ⌘K on the computer.",
            key: .smartPaletteEnabled
          )
          toggleRow(
            "Lane emoji",
            hint: "Picks an emoji for a new lane from its name.",
            key: .smartLaneEmojiEnabled
          )
          // Who pays for Jev, as the last row of what Jev does. It had a
          // panel of its own, which read as a third unrelated block.
          if zen == "signed_in" {
            toggleRow(
              "Use my OpenCode Zen credit",
              hint: "Once the free allowance is out, spend your own OpenCode Zen balance on Jev before \(Brand.name)'s bonus.",
              key: .jevZenCreditEnabled
            )
          } else {
            ADESettingsRow(
              "Use my OpenCode Zen credit",
              hint: zen == "token_expired"
                ? "Your OpenCode Zen sign-in expired. Sign in again on your computer to use your own balance."
                : "Optional. Sign in to OpenCode Zen on your computer to spend your own balance on Jev."
            )
          }
        }
      }
    }
  }

  @ViewBuilder
  private func modelHintRows(_ config: SettingsProjectChatConfig) -> some View {
    let saving = savingKeys.contains(Self.modelHintKey)
    ADESettingsToggleRow(
      title: "Model and effort hint",
      hint: "Suggests a model and effort beside the composer's pickers for a new chat, from how you picked for similar ones.",
      isOn: Binding(get: { config.modelHintMode != .off }, set: { saveModelHint($0 ? lastHintMode : .off) }),
      disabled: saving
    )
    if config.modelHintMode != .off {
      VStack(alignment: .leading, spacing: 8) {
        Text("Suggest")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
        ADEKitSegmented(
          selection: Binding(
            get: { config.modelHintMode == .effortOnly ? SettingsModelHintMode.effortOnly : .modelAndEffort },
            set: { saveModelHint($0) }
          ),
          options: [SettingsModelHintMode.modelAndEffort, .effortOnly].map { (value: $0, title: $0.title) }
        )
        .disabled(saving)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
    }
  }

  private var claudeModsSection: some View {
    ADESettingsSection(
      SettingsChatTopic.claudeMods.title,
      hint: "Claude Code plugins that draw in the chat.",
      symbol: SettingsChatTopic.claudeMods.symbol,
      tint: SettingsChatTopic.claudeMods.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Show what Claude mods draw",
          hint: "What your Claude Code mods draw, on top of the prompt box. Early access in Claude Code, so it can change.",
          key: .claudePluginUiEnabled
        )
      }
    }
  }

  /// On the desktop this card is under Notifications; it is the same
  /// `ai.chat` key, so it sits with the other project chat settings here.
  private var scheduledWorkSection: some View {
    ADESettingsSection(
      SettingsChatTopic.scheduledWork.title,
      hint: "Jobs agents schedule.",
      symbol: SettingsChatTopic.scheduledWork.symbol,
      tint: SettingsChatTopic.scheduledWork.tint
    ) {
      ADESettingsRows {
        toggleRow(
          "Pause all scheduled work",
          hint: "Wakeups, cron tasks, and loops stay armed. Overdue work runs once on resume.",
          key: .scheduledWorkPaused
        )
      }
    }
  }

  private func toggleRow(_ title: String, hint: String?, key: SettingsChatKey) -> some View {
    ADESettingsToggleRow(
      title: title,
      hint: hint,
      isOn: Binding(get: { config?.isOn(key) ?? key.defaultOn }, set: { save(key, $0) }),
      disabled: config == nil || savingKeys.contains(key.rawValue)
    )
  }

  // MARK: - Loading and saving

  private func load() async {
    let generation = fastModeWriteGeneration
    // No answer is not "off": the switch keeps what was read before, or stays
    // unknown.
    if let enabled = await syncService.readFastModeEnabled(), generation == fastModeWriteGeneration {
      fastModeEnabled = enabled
    }
    await loadProjectConfig()
  }

  private func loadProjectConfig() async {
    guard let projectId = syncService.activeProjectId, supportsProjectConfig else { return }
    configError = nil
    async let zenRead = syncService.fetchJevZenState()
    do {
      let loaded = try await syncService.fetchProjectChatConfig()
      // Never read: Smart decisions comes with the other sections, not between
      // them a moment later.
      if zen == nil { zen = await zenRead }
      // The project changed while the read was out: the new load owns the page.
      guard syncService.activeProjectId == projectId else { return }
      // A switch flipped while the read was out keeps its new value.
      var merged = loaded
      if let current = config {
        for key in SettingsChatKey.allCases where savingKeys.contains(key.rawValue) {
          merged.set(key, current.isOn(key))
        }
        if savingKeys.contains(Self.modelHintKey) { merged.modelHintMode = current.modelHintMode }
      }
      config = merged
      if merged.modelHintMode != .off { lastHintMode = merged.modelHintMode }
    } catch {
      if config == nil { configError = SyncUserFacingError.message(for: error) }
    }
    // Nil also when the read failed, and it hides a whole section.
    if let read = await zenRead, syncService.activeProjectId == projectId { zen = read }
  }

  /// Optimistic, like the desktop's `useChatConfigToggle`: a failed save puts
  /// the switch back and says so.
  private func save(_ key: SettingsChatKey, _ value: Bool) {
    guard config != nil, !savingKeys.contains(key.rawValue) else { return }
    config?.set(key, value)
    savingKeys.insert(key.rawValue)
    Task {
      defer { savingKeys.remove(key.rawValue) }
      toast = await SettingsPageCopy.commit(
        failure: "Couldn't save the setting.",
        on: machine,
        revert: { _ in config?.set(key, !value) }
      ) {
        try await syncService.updateProjectChatConfig([key.rawValue: value])
      } ?? toast
    }
  }

  /// The `ai.chat` key of Jev's model and effort hint.
  private static let modelHintKey = "modelHintMode"

  private func saveModelHint(_ next: SettingsModelHintMode) {
    guard let previous = config?.modelHintMode, previous != next, !savingKeys.contains(Self.modelHintKey) else { return }
    config?.modelHintMode = next
    if next != .off { lastHintMode = next }
    savingKeys.insert(Self.modelHintKey)
    Task {
      defer { savingKeys.remove(Self.modelHintKey) }
      toast = await SettingsPageCopy.commit(
        failure: "Couldn't save the setting.",
        on: machine,
        revert: { _ in config?.modelHintMode = previous }
      ) {
        try await syncService.updateProjectChatConfig([Self.modelHintKey: next.rawValue])
      } ?? toast
    }
  }
}

/// The project's chat settings, one per section. The page without a project
/// lists the same ones, dimmed, so the two never drift apart.
private enum SettingsChatTopic: CaseIterable {
  case composer, nextPrompt, smartDecisions, agents, claudeMods, scheduledWork

  var title: String {
    switch self {
    case .composer: return "Composer"
    case .agents: return "Agents"
    case .nextPrompt: return "Next prompt"
    case .smartDecisions: return "Smart decisions"
    case .claudeMods: return "Claude mods"
    case .scheduledWork: return "Scheduled work"
    }
  }

  var symbol: String {
    switch self {
    case .composer: return "keyboard"
    case .agents: return "sparkles"
    case .nextPrompt: return "text.cursor"
    case .smartDecisions: return "brain"
    case .claudeMods: return "puzzlepiece.extension"
    case .scheduledWork: return "clock"
    }
  }

  var tint: ADESettingsTint {
    switch self {
    case .nextPrompt, .scheduledWork: return .blue
    case .smartDecisions: return .teal
    case .claudeMods: return .orange
    case .composer: return .slate
    case .agents: return .violet
    }
  }

  /// The short line the dimmed list shows.
  var preview: String {
    switch self {
    case .composer: return "Send with Enter on your computers"
    case .agents: return "Questions and Pi extensions"
    case .nextPrompt: return "A guess at your next message"
    case .smartDecisions: return "Quick calls about your chats"
    case .claudeMods: return "Plugins that draw in the chat"
    case .scheduledWork: return "Jobs agents schedule"
    }
  }
}

// MARK: - Dictation

/// The language dictation listens for. Automatic follows the phone's own
/// languages (`DictationLanguage`); the list is every language the on-device
/// transcriber knows. Saved on this phone.
struct SettingsDictationSection: View {
  #if DEBUG
  /// Fixture languages for the preview screen; the simulator's transcriber
  /// supports none.
  var previewLanguages: [Locale]?
  #endif
  @SavedSetting(DictationLanguage.storageKey) private var choice = ""
  @State private var languages: [Locale] = []
  @State private var automatic: Locale?

  var body: some View {
    ADESettingsSection(
      "Dictation",
      hint: "Saved on this phone. Speech is turned into text on the phone and never uploaded; a language used for the first time downloads once.",
      symbol: "mic.fill",
      tint: .teal
    ) {
      ADESettingsRows {
        ADESettingsRow(title: "Language") {
          ADEMenu {
            Picker("Language", selection: $choice) {
              Text(automaticLabel).tag("")
              ForEach(languages, id: \.self) { locale in
                Text(DictationLanguage.displayName(locale)).tag(locale.identifier(.bcp47))
              }
            }
          } label: {
            ADESettingsMenuLabel(text: currentLabel)
          }
          .disabled(languages.isEmpty)
          .accessibilityLabel("Dictation language")
          .accessibilityValue(choice.isEmpty ? automaticLabel : currentLabel)
        }
      }
    }
    .task { await load() }
  }

  private var automaticLabel: String {
    automatic.map { "Automatic (\(DictationLanguage.displayName($0)))" } ?? "Automatic"
  }

  /// The row's value: the menu's own "Automatic (English (United States))"
  /// would crowd the title, so the row says just "Automatic".
  private var currentLabel: String {
    guard !choice.isEmpty else { return "Automatic" }
    let picked = languages.first { $0.identifier(.bcp47) == choice } ?? Locale(identifier: choice)
    return DictationLanguage.displayName(picked)
  }

  private func load() async {
    var supported = await SpeechTranscriber.supportedLocales
    #if DEBUG
    if let previewLanguages { supported = previewLanguages }
    #endif
    languages = supported.sorted {
      DictationLanguage.displayName($0).localizedCaseInsensitiveCompare(DictationLanguage.displayName($1)) == .orderedAscending
    }
    automatic = DictationLanguage.bestLocale(choice: "", preferredLanguages: Locale.preferredLanguages, supported: supported)
  }
}

#if DEBUG
/// `-adePreviewScreen settings-chat`: Settings › Chat with no machine, which
/// leaves the phone's own Dictation section (over fixture languages) and the
/// connect notice.
struct SettingsChatPreviewHost: View {
  @EnvironmentObject private var syncService: SyncService

  var body: some View {
    NavigationStack {
      ADESettingsPage(route: .chat) {
        SettingsDictationSection(
          previewLanguages: ["en-US", "en-GB", "de-DE", "es-ES", "es-MX", "fr-FR", "ja-JP", "zh-CN"].map(Locale.init(identifier:))
        )
        ADESettingsNotice(message: SettingsPageCopy.connectMachine)
      }
    }
  }
}
#endif
