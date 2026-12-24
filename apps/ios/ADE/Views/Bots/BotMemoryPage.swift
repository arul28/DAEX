import Combine
import SwiftUI

// MARK: - Memory (Rules, Skills, Notes, About you, Open work, Archive)

/// A scout's memory page. The notes, rules, skills and archive use the CTO's
/// own editors (autosaving, with conflict reload) through `BotMemoryHost`.
struct BotMemoryPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @StateObject private var host: BotMemoryHost
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var addingOpenWork = false
  @State private var newOpenWorkDraft = ""
  @FocusState private var openWorkFocused: Bool
  @State private var openWorkBusy = false
  @State private var actionError: String?
  @State private var tidying = false
  @State private var tidyNote: String?

  init(bot: BotSummary, home: BotHomeView, model: BotPageModel) {
    self.bot = bot
    self.home = home
    self.model = model
    _host = StateObject(wrappedValue: BotMemoryHost(model: model, bot: bot))
  }

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.memory.title, subtitle: BotSettingsRoute.memory.subtitle, backdrop: .subtle) {
      if let line = botHomePartsLine(bot, home: home) {
        ADEEmptyStateView(
          symbol: "bookmark", title: "Memory unavailable", message: line, tint: bot.look.tintColor
        )
      } else if home.resting {
        BotWakeLine(bot: bot) { await model.loadMemory(bot, sync: syncService) }
      } else if model.memory == nil, let readError = model.errors["memory"] {
        BotReadFailedLine(what: "memory", error: readError) { await model.loadMemory(bot, sync: syncService) }
      } else if let memory = model.memory {
        if let health = memory.health {
          healthSection(health)
        }

        // An older host sends no rules and refuses scope "rules": no editor.
        if memory.rules != nil || memory.rulesHash != nil {
          ADESettingsSection("Rules", hint: "Followed every turn") {
            CtoNotesEditor(
              store: host,
              scope: .rules,
              text: memory.rules ?? "",
              hash: memory.rulesHash,
              limit: memory.rulesLimitBytes ?? ctoRulesMaxBytes,
              placeholder: "- Ask before landing a PR.",
              accent: ADEColor.accentText
            )
          }
        }

        if let skills = memory.skills {
          ADESettingsSection("Skills", hint: "One how-to per kind of task") {
            CtoSkillsList(store: host, skills: skills, accent: ADEColor.accentText, ownerName: bot.name)
              .padding(.horizontal, ADEKit.inset)
              .adeKitCard(padding: nil)
          }
        }

        ADESettingsSection("Notes", hint: "One note per line") {
          CtoNotesEditor(
            store: host,
            scope: .project,
            text: memory.memory,
            hash: memory.memoryHash,
            limit: memory.memoryLimitBytes ?? 4096,
            overflowMovesOut: memory.notesOverflowArchives == true,
            placeholder: "- Deploys go through the release lane",
            accent: ADEColor.accentText
          )
        }

        ADESettingsSection("About you", hint: "Shared by your scouts here") {
          CtoNotesEditor(
            store: host,
            scope: .user,
            text: memory.userNotes ?? "",
            hash: memory.userNotesHash,
            limit: memory.userNotesLimitBytes ?? 2048,
            placeholder: "- Prefers short answers",
            accent: ADEColor.accentText
          )
        }

        openWorkSection(memory.openWork ?? [])

        ADESettingsSection("Archive", hint: "What left the notes, facts from past turns, and story versions") {
          CtoArchiveSection(store: host, accent: bot.look.tintColor)
        }

        if let error = actionError ?? host.errorText {
          ADENoticeCard(
            title: "Couldn't update memory", message: error,
            icon: "exclamationmark.triangle", tint: ADEColor.danger,
            actionTitle: nil, action: nil,
            onDismiss: {
              if actionError != nil { actionError = nil } else { host.errorText = nil }
            }
          )
        } else if let readError = model.errors["memory"] {
          BotReadFailedLine(what: "memory", error: readError) { await model.loadMemory(bot, sync: syncService) }
        }
      } else {
        ADELoadingStateView(title: "Loading memory…")
          .adeKitCard(padding: nil)
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task(id: home.live) { await model.loadMemory(bot, sync: syncService) }
    .onChange(of: bot) { _, next in host.bot = next }
  }

  /// Desktop `CtoMemoryHealth`: how full the memory is, and Tidy now. A tidy
  /// only ever makes memory smaller; the chat shows it with Undo.
  private func healthSection(_ health: CtoMemoryHealth) -> some View {
    func size(_ bytes: Int) -> String {
      bytes >= 1024 ? String(format: "%.1f KB", Double(bytes) / 1024) : "\(bytes) bytes"
    }
    let finishedWork = health.previewFinishedWork
    let status = health.previewSavedBytes > 0
      ? "A tidy would free \(size(health.previewSavedBytes))"
      : finishedWork > 0
        ? "A tidy would clear \(finishedWork) finished open-work \(finishedWork == 1 ? "item" : "items")"
        : "Nothing to tidy right now"
    let lastTidy = health.lastTidyAt.flatMap { BotRegistry.parseISODate($0) }
      .map { " · tidied \($0.formatted(.relative(presentation: .numeric)))" } ?? ""
    return ADESettingsSection("Memory health", hint: "Tidies by itself after 12 of your messages once it's three-quarters full, never on a timer") {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 12) {
          ADESettingsIconTile(symbol: "wand.and.sparkles", size: 36)
          Text(status)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button(tidying ? "Tidying…" : "Tidy now") {
            Task { await tidyNow() }
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(tidying || model.isFixture)
          .accessibilityIdentifier("Bot.Memory.TidyNow")
        }
        if health.hotLimitBytes > 0 {
          ProgressView(value: min(1, max(0, Double(health.hotBytes) / Double(health.hotLimitBytes))))
            .tint(bot.look.tintColor)
            .accessibilityLabel("Memory in use")
        }
        Text(tidyNote ?? "\(size(health.hotBytes)) of \(size(health.hotLimitBytes)) in use\(lastTidy)")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard()
    }
  }

  private func tidyNow() async {
    tidying = true
    tidyNote = nil
    defer { tidying = false }
    do {
      let result = try await syncService.botsCall(bot, method: "tidyMemory", args: [:], as: CtoTidyMemoryResult.self)
      tidyNote = result.tidied ? "Tidied. The chat shows what changed, with Undo." : (result.note ?? "Nothing to tidy right now.")
      if result.tidied { ADEHaptics.light() }
      await model.loadMemory(bot, sync: syncService)
    } catch {
      tidyNote = ctoShortError(error, fallback: "Couldn't tidy the memory")
      ADEHaptics.error()
    }
  }

  private func openWorkSection(_ items: [CtoOpenWorkItem]) -> some View {
    ADESettingsSection("Open work") {
      if !model.isFixture && (!items.isEmpty || addingOpenWork) {
        Button(addingOpenWork ? "Cancel" : "Add") {
          addingOpenWork.toggle()
          if !addingOpenWork { newOpenWorkDraft = "" }
        }
        .buttonStyle(ADEKitButtonStyle())
      }
    } content: {
      if items.isEmpty && !addingOpenWork {
        ADEEmptyStateView(
          symbol: "checklist", title: "Nothing open",
          message: "Add a task for \(bot.name) to keep track of.", tint: bot.look.tintColor
        ) {
          if !model.isFixture {
            Button { addingOpenWork = true } label: {
              Label("Add", systemImage: "plus").frame(minHeight: 44)
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
          }
        }
      } else {
        ADESettingsRows {
          if addingOpenWork {
            HStack(spacing: 10) {
              TextField("Track an item…", text: $newOpenWorkDraft, prompt: Text("Track an item…").foregroundStyle(ADEColor.textSecondary))
                .font(.body)
                .foregroundStyle(ADEColor.textPrimary)
                .focused($openWorkFocused)
                .onAppear { openWorkFocused = true }
                .frame(minHeight: 44)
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
          ForEach(items) { item in
            HStack(alignment: .top, spacing: 10) {
              Button {
                Task { await toggleOpenWork(item) }
              } label: {
                Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 18))
                  .foregroundStyle(item.isDone ? ADEColor.success : ADEColor.textSecondary)
                  .frame(width: 36, height: 36)
              }
              .buttonStyle(.plain)
              .disabled(openWorkBusy || model.isFixture)
              VStack(alignment: .leading, spacing: 2) {
                Text(item.displayTitle)
                  .font(.system(size: 14.5))
                  .foregroundStyle(item.isDone ? ADEColor.textSecondary : ADEColor.textPrimary)
                  .strikethrough(item.isDone)
                  .fixedSize(horizontal: false, vertical: true)
                if let detail = item.detail, !detail.isEmpty {
                  Text(detail)
                    .font(.system(size: 12))
                    .foregroundStyle(ADEColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
              Spacer(minLength: 6)
              if !model.isFixture {
                Button {
                  Task { await removeOpenWork(item) }
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ADEColor.textSecondary)
                    .frame(width: 36, height: 36)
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

/// A scout's memory, as the CTO's Memory editors read and write it. Every call
/// goes to the scout's home through its page model; the archive's query,
/// filter and pages live here.
@MainActor
final class BotMemoryHost: ObservableObject, CtoMemoryHost {
  let model: BotPageModel
  var bot: BotSummary
  @Published var errorText: String?
  @Published private(set) var busyIds: Set<String> = []
  private(set) var writtenSkills: [String: CtoSkillFile] = [:]
  @Published private(set) var archive: CtoArchivePage?
  @Published private(set) var archiveError: String?
  @Published var archiveQuery = ""
  @Published var archiveFilter: CtoStore.ArchiveFilter = .all
  @Published private(set) var archiveLoadingMore = false
  @Published private(set) var archivePageKey: String?
  /// Drops an archive answer to an older query or filter.
  private var archiveGeneration = 0
  private var forwardModel: AnyCancellable?

  init(model: BotPageModel, bot: BotSummary) {
    self.model = model
    self.bot = bot
    // The memory lives on the page model: its changes redraw the editors.
    forwardModel = model.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
  }

  private var sync: SyncService { SyncMenuSafePublisher.shared.service }
  /// The previews have no host and a resting cloud home is read-only.
  private var writable: Bool { !model.isFixture && sync.botHomeView(bot).live }

  var memory: CtoMemory? { model.memory }
  var canEditNotes: Bool { writable }
  var canEditSkills: Bool { writable }
  var canDeleteSkills: Bool { writable }
  var canRecallArchive: Bool { writable }
  var archiveRequestKey: String {
    "\(archiveFilter.rawValue)|\(archiveQuery.trimmingCharacters(in: .whitespacesAndNewlines))"
  }
  var archiveHomeKey: String { bot.id }

  func noteSaved() { model.noteSaved() }

  @discardableResult
  func loadMemory() async -> Bool {
    // A home that is not live reads nothing: say so, so a conflict's Reload keeps the draft.
    guard sync.botHomeView(bot).live else { return false }
    await model.loadMemory(bot, sync: sync)
    return model.errors["memory"] == nil
  }

  func saveNotes(_ scope: CtoStore.NotesScope, text: String, baseHash: String?) async -> CtoStore.NotesSaveResult {
    guard writable else { return .failed("Not connected") }
    do {
      try await model.updateNotes(scope: scope.rawValue, text: text, baseHash: baseHash, bot: bot, sync: sync)
      return .saved
    } catch {
      return ctoNotesSaveResult(error)
    }
  }

  func loadSkill(_ name: String) async throws -> CtoSkillFile? {
    guard writable else { return nil }
    return try await model.readSkill(name, bot: bot, sync: sync)
  }

  func saveSkill(_ name: String, text: String, baseHash: String?) async -> CtoStore.NotesSaveResult {
    guard writable else { return .failed("Not connected") }
    do {
      let write = try await model.writeSkill(name, text: text, baseHash: baseHash, bot: bot, sync: sync)
      writtenSkills[name] = write.skill
      return .saved
    } catch {
      return ctoNotesSaveResult(error)
    }
  }

  @discardableResult
  func deleteSkill(_ name: String) async -> Bool {
    guard writable else { return false }
    let key = "skill:\(name)"
    busyIds.insert(key)
    defer { busyIds.remove(key) }
    do {
      try await model.deleteSkill(name, bot: bot, sync: sync)
      errorText = nil
      ADEHaptics.light()
      return true
    } catch {
      errorText = ctoShortError(error, fallback: "Couldn't delete the skill")
      ADEHaptics.error()
      return false
    }
  }

  func loadArchive(more: Bool) async {
    let key = archiveRequestKey
    if more && archivePageKey != key { return }
    guard writable else {
      archive = CtoArchivePage(available: true, mode: "recent")
      archivePageKey = key
      return
    }
    let before = more ? archive?.nextBefore : nil
    if more && before == nil { return }
    if !more { archiveGeneration += 1 }
    let generation = archiveGeneration
    if more { archiveLoadingMore = true }
    defer { if more { archiveLoadingMore = false } }
    do {
      let page = try await model.searchArchive(query: archiveQuery, kinds: archiveFilter.kinds, before: before, bot: bot, sync: sync)
      guard generation == archiveGeneration else { return }
      if more, var current = archive {
        current.entries += page.entries
        current.nextBefore = page.nextBefore
        current.counts = page.counts ?? current.counts
        archive = current
      } else {
        archive = page
        archivePageKey = key
      }
      archiveError = nil
    } catch {
      // A newer search cancelled this one; it shows its own result.
      if error is CancellationError || Task.isCancelled { return }
      guard generation == archiveGeneration else { return }
      archiveError = ctoShortError(error, fallback: "Couldn't read the archive")
    }
  }

  func fullArchiveText(_ entry: CtoArchiveEntry) async -> String {
    guard entry.truncated == true, writable else { return entry.text }
    let page = try? await sync.botsCall(bot, method: "searchMemoryArchive", args: ["id": entry.id], as: CtoArchivePage.self)
    return page?.entries.first?.text ?? entry.text
  }

  func recallArchived(_ entry: CtoArchiveEntry) async {
    guard writable else { return }
    let key = "archive:\(entry.id)"
    busyIds.insert(key)
    defer { busyIds.remove(key) }
    do {
      try await model.recallArchived(entry, bot: bot, sync: sync)
      ADEHaptics.light()
      await loadArchive(more: false)
    } catch {
      archiveError = ctoShortError(error, fallback: "Couldn't pin it")
      ADEHaptics.error()
    }
  }
}
