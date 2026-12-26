import SwiftUI

/// Settings › Voice: voice calls, then dictation, as the desktop's Voice tab
/// has them (`VoiceSettingsSection.tsx`). The call settings are the account's,
/// shared with every computer; dictation is this phone's own.
struct SettingsVoicePage: View {
  @EnvironmentObject private var account: AccountService
  @ObservedObject private var store = VoicePreferencesStore.shared
  /// DAEX's own voice is in the plan and has minutes left. Nil until read.
  @State private var daexReady: Bool?

  var body: some View {
    ADESettingsPage(route: .voice) {
      if account.isSignedIn {
        SettingsVoiceCallsSection(value: store.value, daexReady: daexReady, change: store.change)
        if let error = store.saveError {
          ADESettingsNotice(message: "That change wasn't saved. \(error)", tone: .crit)
        }
      } else {
        ADESettingsNotice(message: "Sign in to your \(Brand.name) account to make voice calls.")
      }
      if SpeechDictationService.isAvailable {
        SettingsDictationSection()
      }
    }
    .task(id: account.isSignedIn) {
      guard account.isSignedIn else { return }
      async let settings: Void = store.refresh()
      async let status = try? VoiceAccountClient().status()
      _ = await settings
      if let status = await status { daexReady = status.ready }
    }
  }
}

struct SettingsVoiceCallsSection: View {
  let value: VoicePreferences
  let daexReady: Bool?
  let change: ((inout VoicePreferences) -> Void) -> Void

  /// The voice a call would use now, so the page offers that one's voices.
  private var engine: VoiceEngine {
    switch value.engine {
    case .daex: return .daex
    case .codex: return .codex
    case .auto: return daexReady == false ? .codex : .daex
    }
  }

  var body: some View {
    ADESettingsSection(
      "Voice calls", hint: "The same on all your devices.",
      symbol: "phone.fill", tint: .green
    ) {
      ADESettingsRows {
        ADESettingsToggleRow(title: "Voice calls", isOn: binding(\.enabled))
        if value.enabled {
          choice("Runs on", hint: value.engine.settingsHint, VoicePreferences.Engine.allCases, \.engine) { $0.settingsLabel }
          voiceRow
        }
      }
    }
    if value.enabled {
      ADESettingsSection("Style", symbol: "waveform", tint: .teal) {
        ADESettingsRows {
          choice("Personality", hint: "How the voice talks to you", VoicePreferences.Personality.allCases, \.personality) {
            $0.rawValue.capitalized
          }
          if value.personality == .custom {
            SettingsVoiceTextRow(
              title: "Your style", placeholder: "Dry humour, short answers", text: value.customPersonality, limit: 600, lines: 3
            ) { text in change { $0.customPersonality = text } }
          }
          choice("Progress updates", hint: "While the agent works", VoicePreferences.Updates.allCases, \.updates) {
            $0.settingsLabel
          }
          ADESettingsToggleRow(title: "Sound cues", hint: "Soft tones during a call", isOn: binding(\.soundCues))
          SettingsVoiceTextRow(title: "Call me", placeholder: "Your name", text: value.preferredName, limit: 60) { text in
            change { $0.preferredName = text }
          }
          SettingsVoiceTextRow(title: "Language", placeholder: "Automatic", text: value.language, limit: 60) { text in
            change { $0.language = text }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var voiceRow: some View {
    switch engine {
    case .daex:
      choice("Voice", hint: VoicePreferences.geminiTones[value.geminiVoice], VoicePreferences.geminiVoices, \.geminiVoice) { name in
        VoicePreferences.geminiTones[name].map { "\(name) · \($0)" } ?? name
      } current: { $0 }
    case .codex:
      ADESettingsRow(title: "Voice") {
        ADEMenu {
          Picker("Voice", selection: Binding(
            get: { value.voiceExplicit ? value.voice : "" },
            set: { name in
              change {
                $0.voice = name.isEmpty ? VoicePreferences.defaultCodexVoice : name
                $0.voiceExplicit = !name.isEmpty
              }
            }
          )) {
            Text("Your ChatGPT voice").tag("")
            ForEach(VoicePreferences.codexVoices, id: \.self) { Text($0.capitalized).tag($0) }
          }
        } label: {
          ADESettingsMenuLabel(text: value.voiceExplicit ? value.voice.capitalized : "Your ChatGPT voice")
        }
        .accessibilityLabel("Voice")
      }
    }
  }

  private func binding(_ key: WritableKeyPath<VoicePreferences, Bool>) -> Binding<Bool> {
    Binding(get: { value[keyPath: key] }, set: { next in change { $0[keyPath: key] = next } })
  }

  private func choice<Value: Hashable>(
    _ title: String, hint: String?, _ values: [Value], _ key: WritableKeyPath<VoicePreferences, Value>,
    label: @escaping (Value) -> String, current: ((Value) -> String)? = nil
  ) -> some View {
    ADESettingsRow(title: title, hint: hint) {
      ADEMenu {
        Picker(title, selection: Binding(get: { value[keyPath: key] }, set: { next in change { $0[keyPath: key] = next } })) {
          ForEach(values, id: \.self) { Text(label($0)).tag($0) }
        }
      } label: {
        ADESettingsMenuLabel(text: (current ?? label)(value[keyPath: key]))
      }
      .accessibilityLabel(title)
    }
  }
}

/// A row to type in. It saves when typing ends, not on every letter.
private struct SettingsVoiceTextRow: View {
  let title: String
  let placeholder: String
  let text: String
  let limit: Int
  var lines = 1
  let save: (String) -> Void

  @State private var draft = ""
  /// The draft before anyone typed. Only typing saves: the account's text may
  /// have changed on another device meanwhile.
  @State private var untouched = ""
  @FocusState private var focused: Bool

  var body: some View {
    ADESettingsRow(title: title, sizesControlFirst: false) {
      TextField(placeholder, text: $draft, axis: lines > 1 ? .vertical : .horizontal)
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(lines > 1 ? .leading : .trailing)
        .lineLimit(1...lines)
        .submitLabel(.done)
        .focused($focused)
        .onSubmit { focused = false }
        .accessibilityLabel(title)
    }
    .onAppear { show(text) }
    .onChange(of: text) { _, next in if !focused { show(next) } }
    .onChange(of: focused) { _, isFocused in if !isFocused { commit() } }
    .onDisappear { commit() }
  }

  private func show(_ text: String) {
    draft = text
    untouched = text
  }

  private func commit() {
    guard draft != untouched else { return show(text) }
    let next = String(draft.trimmingCharacters(in: .whitespacesAndNewlines).prefix(limit))
    show(next)
    if next != text { save(next) }
  }
}

private extension VoicePreferences.Engine {
  var settingsLabel: String {
    switch self {
    case .auto: return "Automatic"
    case .daex: return "\(Brand.name) (Gemini)"
    case .codex: return "ChatGPT (Codex)"
    }
  }

  var settingsHint: String {
    switch self {
    case .auto: return "\(Brand.name) on paid plans, else ChatGPT"
    case .daex: return "Included in paid plans"
    case .codex: return "Signed in on your computer"
    }
  }
}

private extension VoicePreferences.Updates {
  var settingsLabel: String {
    switch self {
    case .chatty: return "Often"
    case .balanced: return "Sometimes"
    case .quiet: return "Only results"
    }
  }
}

private extension VoicePreferences {
  /// Desktop `GEMINI_VOICE_TONES`.
  static let geminiTones: [String: String] = [
    "Fola": "Warm", "Puck": "Upbeat", "Kore": "Crisp", "Charon": "Deep", "Aoede": "Breezy", "Fenrir": "Bold",
    "Zephyr": "Bright", "Leda": "Youthful", "Orus": "Firm", "Callirrhoe": "Easygoing", "Autonoe": "Clear",
    "Enceladus": "Breathy", "Iapetus": "Grounded", "Umbriel": "Relaxed", "Algieba": "Smooth", "Despina": "Polished",
    "Erinome": "Clean", "Algenib": "Gravelly", "Rasalgethi": "Informative", "Laomedeia": "Lively", "Achernar": "Soft",
    "Alnilam": "Steady", "Schedar": "Even", "Gacrux": "Mature", "Pulcherrima": "Forward", "Achird": "Friendly",
    "Zubenelgenubi": "Casual", "Vindemiatrix": "Gentle", "Sadachbia": "Vibrant", "Sadaltager": "Thoughtful",
    "Sulafat": "Warm",
  ]
}

#if DEBUG
struct SettingsVoicePreviewHost: View {
  @State private var value = VoicePreferences()

  var body: some View {
    NavigationStack {
      ADESettingsPage(route: .voice) {
        SettingsVoiceCallsSection(value: value, daexReady: true) { edit in edit(&value) }
        SettingsDictationSection(previewLanguages: ["en-US", "de-DE", "es-ES"].map(Locale.init(identifier:)))
      }
    }
  }
}
#endif
