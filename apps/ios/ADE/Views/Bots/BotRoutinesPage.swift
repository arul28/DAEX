import SwiftUI

// MARK: - Routines

struct BotRoutinesPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var busyId: String?
  @State private var runningIds: Set<String> = []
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
      }

      if let error {
        ADESettingsNotice(message: error, tone: .crit)
      }
    }
    .refreshable { await model.loadRoutines(bot, sync: syncService) }
    .task { await model.loadRoutines(bot, sync: syncService) }
  }

  private func routineRow(_ item: AgentChatScheduledWorkItem) -> some View {
    let writable = !model.isFixture
    return CtoRoutineRow(
      item: item,
      accent: bot.look.tintColor,
      detailed: true,
      actions: CtoRoutineActions(
        justRan: runningIds.contains(item.id),
        busy: busyId == item.id,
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
