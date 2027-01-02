import SwiftUI

// MARK: - Name, look and personality

/// The name, look and personality sections of Settings › General. All of it is
/// account data, so it stays editable while the scout's home rests or is off.
struct BotLookSections: View {
  let bot: BotSummary
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = BotsStore.shared
  @State private var nameDraft = ""
  @State private var look: BotLook
  @State private var personality: CtoPersonality
  @State private var lookSave: Task<Void, Never>?
  /// The last queued registry write. Each write copies the whole record, so they run one after another.
  @State private var saveChain: Task<Void, Never>?
  @State private var error: String?

  init(bot: BotSummary, model: BotPageModel) {
    self.bot = bot
    self.model = model
    _look = State(initialValue: bot.look)
    _personality = State(initialValue: CtoPersonality(raw: bot.record.personality ?? model.identity?.personality))
  }

  var body: some View {
    // One stack, so the appear and disappear work below runs once for the page.
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      ADESettingsSection("Name and look") {
        BotLookEditor(
          look: Binding(get: { look }, set: { next in
            look = next
            saveLookSoon(next)
          }),
          name: $nameDraft,
          namePlaceholder: bot.name,
          card: true,
          onNameCommit: { enqueueSave(name: nameDraft) }
        )
      }

      ADESettingsSection("Personality", hint: "How \(bot.name) talks") {
        ADESettingsRows {
          ForEach(CtoPersonality.allCases) { option in
            let selected = personality == option
            Button {
              guard !selected else { return }
              ADEHaptics.light()
              personality = option
              enqueueSave(personality: option)
            } label: {
              HStack(alignment: .top, spacing: 12) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                  .font(.system(size: 18))
                  .foregroundStyle(selected ? look.tintColor : ADEColor.textSecondary)
                  .frame(width: 36, height: 36)
                  .background(selected ? look.tintColor.opacity(0.12) : .clear, in: Circle())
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
              .background(selected ? look.tintColor.opacity(0.06) : Color.clear)
              .contentShape(Rectangle())
            }
            .buttonStyle(ADEKitRowButtonStyle())
            .accessibilityLabel("\(option.title). \(option.example)")
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }

      if let error {
        ADENoticeCard(
          title: "Couldn't save all changes", message: error,
          icon: "exclamationmark.triangle", tint: ADEColor.danger,
          actionTitle: nil, action: nil, onDismiss: { self.error = nil }
        )
      }
    }
    .onAppear {
      nameDraft = bot.name
      personality = CtoPersonality(raw: bot.record.personality ?? model.identity?.personality)
    }
    .onDisappear {
      guard lookSave != nil else { return }
      lookSave?.cancel()
      lookSave = nil
      enqueueSave(look: look)
    }
  }

  /// One write once the person stops picking, not one per tap.
  private func saveLookSoon(_ next: BotLook) {
    lookSave?.cancel()
    lookSave = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 900_000_000)
      guard !Task.isCancelled else { return }
      lookSave = nil
      enqueueSave(look: next)
    }
  }

  /// Runs this save after every earlier one, so each reads the record the last one wrote.
  private func enqueueSave(name: String? = nil, look newLook: BotLook? = nil, personality newPersonality: CtoPersonality? = nil) {
    let previous = saveChain
    saveChain = Task { @MainActor in
      await previous?.value
      await save(name: name, look: newLook, personality: newPersonality)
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
    } catch let failure {
      error = failure.localizedDescription
      return
    }
    error = nil
    model.noteSaved()
    // Mirror name/personality onto the live home identity when reachable. The
    // account copy is saved either way; a home that refuses it says so.
    guard syncPublishes.service.botHomeView(bot).live else { return }
    var patch = CtoIdentityPatch()
    if let name, let clean = BotRegistry.normalizeName(name) { patch.name = clean }
    if let newPersonality { patch.personality = newPersonality.rawValue }
    guard patch.name != nil || patch.personality != nil else { return }
    do {
      try await model.updateIdentity(patch, bot: bot, sync: syncPublishes.service)
    } catch let failure {
      error = "Saved here, but \(record.name)'s computer didn't take it: \(failure.localizedDescription)"
    }
  }
}
