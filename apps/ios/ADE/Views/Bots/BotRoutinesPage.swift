import SwiftUI
import UIKit

// MARK: - Routines

struct BotRoutinesPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  /// Per row: a row whose call is still running ignores a second tap (a test starts an agent turn).
  @State private var busyIds: Set<String> = []
  @State private var runningIds: Set<String> = []
  @State private var error: String?
  @State private var eventTriggers: [BotEventTrigger] = []
  @State private var deletingTrigger: BotEventTrigger?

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
                routineRow(item)
              }
            }
          }
        }

        if !finished.isEmpty {
          ADESettingsSection("Recently ran") {
            ADESettingsRows {
              ForEach(finished) { item in
                routineRow(item)
              }
            }
          }
        }

        if !eventTriggers.isEmpty {
          ADESettingsSection("Event triggers", hint: "Skipped events never wake \(bot.name): 0 tokens") {
            ADESettingsRows {
              ForEach(eventTriggers) { trigger in
                eventTriggerRow(trigger)
              }
            }
          }
        }
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .refreshable {
      await model.loadRoutines(bot, sync: syncService)
      await loadEventTriggers()
    }
    .task {
      await model.loadRoutines(bot, sync: syncService)
      await loadEventTriggers()
    }
    .confirmationDialog(
      "Delete \"\(deletingTrigger?.ruleName ?? "this trigger")\"?",
      isPresented: Binding(get: { deletingTrigger != nil }, set: { if !$0 { deletingTrigger = nil } }),
      titleVisibility: .visible,
      presenting: deletingTrigger
    ) { trigger in
      Button("Delete trigger", role: .destructive) { Task { await deleteTrigger(trigger) } }
      Button("Keep it", role: .cancel) {}
    } message: { trigger in
      Text(trigger.preset == "email" ? "The address stops working." : "The URL stops working. Whatever calls it will get an error.")
    }
  }

  // MARK: Event triggers

  /// Webhook and email automations that ring this scout's chat, with how many
  /// ran and how many were skipped before any model saw them. Made by asking
  /// in chat; here they are paused, tested or deleted.
  private func eventTriggerRow(_ trigger: BotEventTrigger) -> some View {
    let writable = !model.isFixture
    let last = trigger.lastOutcome.map { outcome in
      let ago = trigger.lastReceivedAt.flatMap { ctoDescribeAgo($0, now: Date()) }
      return ago.map { "Last: \(outcome) \($0)" } ?? "Last: \(outcome)"
    }
    return ADESettingsRow(
      title: trigger.ruleName,
      hint: [trigger.countsLine, last].compactMap { $0 }.joined(separator: "\n"),
      symbol: trigger.preset == "email" ? "envelope" : "bolt.horizontal",
      tint: .accent
    ) {
      HStack(spacing: 6) {
        Toggle("", isOn: Binding(
          get: { trigger.enabled },
          set: { on in Task { await setTriggerEnabled(trigger, enabled: on) } }
        ))
        .labelsHidden()
        .disabled(!writable || busyIds.contains(trigger.id))
        .accessibilityLabel(trigger.enabled ? "Pause \(trigger.ruleName)" : "Resume \(trigger.ruleName)")
        ADEMenu {
          // A paused trigger logs a test as skipped and starts nothing.
          if trigger.ownedHere && trigger.enabled && trigger.preset != "email" {
            Button("Send test", systemImage: "paperplane") { Task { await testTrigger(trigger) } }
          }
          if let address = trigger.address {
            Button(trigger.emailAddress != nil ? "Copy address" : "Copy URL", systemImage: "doc.on.doc") {
              UIPasteboard.general.string = address
              ADEHaptics.light()
            }
          }
          Button("Delete trigger", systemImage: "trash", role: .destructive) { deletingTrigger = trigger }
        } label: {
          Image(systemName: "ellipsis")
            .frame(width: 32, height: 32)
            .contentShape(Rectangle())
        }
        .disabled(!writable || busyIds.contains(trigger.id))
        .accessibilityLabel("More for \(trigger.ruleName)")
      }
    }
  }

  @MainActor
  private func loadEventTriggers() async {
    guard home.live, !model.isFixture else { return }
    do {
      let rows = try await syncService.botsCall(bot, method: "listEventTriggers", args: [:], as: [BotEventTriggerLossy].self)
      eventTriggers = rows.compactMap(\.value)
    } catch let failure {
      eventTriggers = []
      // An older home doesn't know the method: it has no event triggers to show.
      let code = (failure as NSError).userInfo["ADEErrorCode"] as? String
      let text = failure.localizedDescription
      if code != "unknown_method" && !text.contains("isn't a call a") {
        error = text
      }
    }
  }

  @MainActor
  private func setTriggerEnabled(_ trigger: BotEventTrigger, enabled: Bool) async {
    guard busyIds.insert(trigger.id).inserted else { return }
    error = nil
    defer { busyIds.remove(trigger.id) }
    do {
      let rows = try await syncService.botsCall(bot, method: "setEventTriggerEnabled", args: ["ruleId": trigger.ruleId, "enabled": enabled], as: [BotEventTriggerLossy].self)
      eventTriggers = rows.compactMap(\.value)
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func testTrigger(_ trigger: BotEventTrigger) async {
    guard busyIds.insert(trigger.id).inserted else { return }
    error = nil
    defer { busyIds.remove(trigger.id) }
    do {
      let raw = try await syncService.botsCall(bot, method: "testEventTrigger", args: ["ruleId": trigger.ruleId])
      // A URL that answered the test with an error comes back as `ok: false`, not a throw.
      if let result = raw as? [String: Any], (result["ok"] as? Bool) == false {
        let response = (result["response"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let status = (result["status"] as? Int).map { "HTTP \($0)" } ?? "an error"
        error = "The test didn't go through: \(response.isEmpty ? status : response)"
      } else {
        ADEHaptics.success()
      }
      await loadEventTriggers()
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  @MainActor
  private func deleteTrigger(_ trigger: BotEventTrigger) async {
    guard busyIds.insert(trigger.id).inserted else { return }
    error = nil
    defer { busyIds.remove(trigger.id) }
    do {
      let rows = try await syncService.botsCall(bot, method: "deleteEventTrigger", args: ["ruleId": trigger.ruleId], as: [BotEventTriggerLossy].self)
      eventTriggers = rows.compactMap(\.value)
    } catch let failure {
      error = failure.localizedDescription
    }
  }

  private func routineRow(_ item: AgentChatScheduledWorkItem) -> some View {
    let writable = !model.isFixture
    return CtoRoutineRow(
      item: item,
      accent: bot.look.tintColor,
      detailed: true,
      actions: CtoRoutineActions(
        justRan: runningIds.contains(item.id),
        busy: busyIds.contains(item.id),
        canPause: writable,
        canRunNow: writable,
        canCancel: writable,
        setPaused: { paused in Task { await setPaused(item, paused: paused) } },
        runNow: { Task { await runNow(item) } },
        cancel: { Task { await cancel(item) } }
      ),
      showsActionButtons: true
    )
    .padding(.horizontal, ADEKit.inset)
  }

  @MainActor
  private func setPaused(_ item: AgentChatScheduledWorkItem, paused: Bool) async {
    guard busyIds.insert(item.id).inserted else { return }
    error = nil
    defer { busyIds.remove(item.id) }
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
    guard busyIds.insert(item.id).inserted else { return }
    runningIds.insert(item.id)
    error = nil
    defer {
      busyIds.remove(item.id)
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
    guard busyIds.insert(item.id).inserted else { return }
    error = nil
    defer { busyIds.remove(item.id) }
    do {
      try await model.cancelRoutine(item, bot: bot, sync: syncService)
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}
