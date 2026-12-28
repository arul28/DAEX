import SwiftUI

// A cloud lane's computer in a chat's header: the state button, the status
// sheet it opens, and Sleep with its question. Reading it never wakes the
// computer; only its actions do.

// MARK: - Sleep, as every place on the phone asks it

/// What runs where a Sleep was asked for: chats, or the CLI session whose header asked.
enum CloudSleepRunning: Equatable { case chats, session }

/// The question before a Sleep (a Mac: Stop now), desktop's `confirmCloudSleep`
/// in its short form: what stops, nothing else. No lane name in it.
struct CloudSleepQuestion: Equatable, Identifiable {
  let title: String
  let message: String
  let confirmLabel: String
  var id: String { "\(title)|\(message)" }
}

/// Nil when nothing runs there: the Sleep goes without a question. `running`
/// nil: the phone couldn't read what runs (no status answer), so it asks
/// anyway, in words that don't claim a count.
func cloudSleepQuestion(running: Int?, what: CloudSleepRunning = .chats, mac: Bool) -> CloudSleepQuestion? {
  if let running, running <= 0 { return nil }
  let message: String
  if what == .session {
    message = "This session stops."
  } else if let running {
    message = running == 1 ? "1 chat is running. It stops." : "\(running) chats are running. They stop."
  } else {
    message = "Running chats stop."
  }
  return CloudSleepQuestion(
    title: mac ? "Stop this Mac?" : "Sleep this computer?",
    message: message,
    confirmLabel: mac ? "Stop" : "Sleep"
  )
}

/// How many chats run on a computer, from its status read (`activity`, the
/// server's read of the computer): nil when the read gave no answer.
func cloudRunningCount(_ live: CloudComputerLiveStatus?) -> Int? {
  guard let activity = live?.activity else { return nil }
  let agents = max(0, activity.runningAgents ?? 0)
  return activity.busy == true ? max(1, agents) : agents
}

/// The lane status sheet's reads: the computer's status and the account's
/// moves, both account calls that never wake it. Live by default; a fixture
/// injects seeded answers (`CloudLaneStatusFixture`).
struct CloudLaneStatusReader {
  struct Calls {
    var status: @MainActor (_ instanceId: String) async throws -> CloudComputerLiveStatus
    var moves: @MainActor () async throws -> [CloudServerMove]
  }

  /// This open's calls; nil when the phone has no account client.
  var calls: @MainActor (SyncService) async -> Calls?

  static let live = CloudLaneStatusReader { sync in
    sync.refreshCloudServerIfStale()
    guard let client = await sync.cloudServerClient() else { return nil }
    return Calls(
      status: { try await client.computerStatus(instanceId: $0) },
      moves: { try await client.moves() }
    )
  }
}

private struct CloudLaneStatusReaderKey: EnvironmentKey {
  static let defaultValue = CloudLaneStatusReader.live
}

extension EnvironmentValues {
  var cloudLaneStatusReader: CloudLaneStatusReader {
    get { self[CloudLaneStatusReaderKey.self] }
    set { self[CloudLaneStatusReaderKey.self] = newValue }
  }
}

/// The Sleeps this phone asked from a cloud button, by instance id, while
/// they run: the button reads going to sleep from the tap, with no second
/// Sleep. An account call by the computer's id, no machine pin, the same
/// route the machine page's Sleep uses (`POST /cloud/instances/:id/sleep`).
@MainActor
final class CloudLaneSleepRequests: ObservableObject {
  static let shared = CloudLaneSleepRequests()
  @Published private(set) var asked: Set<String> = []

  func isAsked(_ instanceId: String?) -> Bool {
    instanceId.map { asked.contains($0) } ?? false
  }

  /// Sleeps (a Mac: stops) the computer, says how it went in a toast, then
  /// reads the account's computers again so every mark moves.
  func sleep(instanceId: String, name: String, mac: Bool, isBorrowed: Bool = false, using sync: SyncService) async {
    guard !asked.contains(instanceId) else { return }
    asked.insert(instanceId)
    defer { asked.remove(instanceId) }
    let actions = CloudLaneActions.shared
    let failed: String
    if isBorrowed {
      failed = mac ? "Couldn't stop this borrowed Mac" : "Couldn't put this borrowed computer to sleep"
    } else {
      failed = mac ? "Couldn't stop \(name)'s Mac" : "Couldn't put \(name)'s computer to sleep"
    }
    guard let client = await sync.cloudServerClient() else {
      ADEHaptics.error()
      actions.toast = ADEToastMessage(text: failed, kind: .failure, detail: "Sign in to \(Brand.name), then try again.")
      return
    }
    do {
      _ = try await client.sleep(instanceId: instanceId)
      ADEHaptics.success()
      let okText: String
      if isBorrowed {
        okText = mac ? "Stopping this borrowed Mac. Its drive is saved." : "Putting this borrowed computer to sleep."
      } else {
        okText = mac ? "\(name)'s Mac is stopping. Its drive is saved." : "\(name)'s computer is going to sleep."
      }
      actions.toast = ADEToastMessage(text: okText, kind: .info)
    } catch {
      CrashReporting.breadcrumb("cloud.lane_status", message: "sleep_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      ADEHaptics.error()
      actions.toast = ADEToastMessage(text: failed, kind: .failure, detail: cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't do that.")
    }
    await sync.refreshCloudServerInstances()
  }
}

/// The computer a cloud button's sheet is about.
enum CloudLaneStatusSubject: Equatable {
  /// A lane's (or a scout's) own computer.
  case lane(fleetKey: String)
  /// A computer a chat borrowed. `chatComputer`: the cloud computer the chat itself runs on ("Mac", "Linux computer"); nil on a person's own machine.
  case borrowed(instanceId: String, chatComputer: String?)
}

/// The cloud button's sheet: desktop's cloud lane menu on the phone. On top,
/// what the computer is and its state; while on, the price now and why, this
/// run, credits left and what happens when work stops; asleep or stopped, a
/// few short lines; trouble always, the rest behind Details. Under it, what
/// can be done: wake or start it, keep it, change its size (its page), sleep
/// or stop it, the DAEX Cloud page (ads are managed there), delete the lane.
///
/// Account level, by the computer's DAEX Cloud id: no machine pin. Reading
/// never wakes it (the account's list, one status read and one moves read
/// when it opens). Only Wake (the chat's own wake path), Sleep, Keep and
/// Delete act on it. A host for the computer page and the delete it opens.
struct CloudLaneStatusSheet: View {
  let subject: CloudLaneStatusSubject
  var inTerminal = false
  var trackedCli = false
  var turnRunning: Bool? = nil
  /// A failed wake or a refusal the terminal's button shows.
  var problem: String? = nil
  var problemRetry = false
  /// Name of the scout or subject owning this computer (when it has no lane).
  var displayName: String? = nil
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = AccountCloudStore.shared
  @ObservedObject private var sleeps = CloudLaneSleepRequests.shared
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var computerActions = CloudComputerActions.shared
  @ObservedObject private var botsStore = BotsStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  private var syncService: SyncService { syncPublishes.service }

  private enum LiveRead: Equatable { case reading, read, failed, unsupported }
  @State private var live: CloudComputerLiveStatus?
  @State private var liveRead: LiveRead = .reading
  @State private var liveAttempt = 0
  @State private var move: CloudServerMove?
  @State private var inspectorOpen = false
  @State private var sleepAsk: PendingSleep?
  @State private var keeping = false
  /// A computer kept after a failed save, waiting on its Delete anyway confirm.
  @State private var heldDeleteAsk: (instanceId: String, words: CloudIdleHeldWords)?
  @State private var deletingHeld = false
  @State private var cloudPageOpen = false
  /// A Cloud Mac's screen, over the sheet: the computer it was opened for, so
  /// it stays (and closes) even if the computer leaves the account's list.
  @State private var macScreen: CloudMacScreenTarget?
  @State private var confirmClear = false
  @State private var confirmFree = false
  @State private var confirmDeleteBorrowed = false
  @State private var wakingBorrowed = false
  @State private var deletingBorrowed = false
  /// A Clear caches this sheet started runs now (its link reads "Clearing…").
  @State private var clearing = false

  private var isBorrowed: Bool { fleetKey == nil }

  /// The lane's computer key; nil for a borrowed computer.
  private var fleetKey: String? {
    if case .lane(let fleetKey) = subject { return fleetKey }
    return nil
  }

  /// True when the borrowing chat itself runs on a cloud computer: no ad pays for the borrowed one.
  private var chatRunsOnCloudComputer: Bool { chatComputer != nil || instance?.borrowedByCloudChat == true }
  private var chatComputer: String? {
    if case .borrowed(_, let chatComputer) = subject { return chatComputer }
    return nil
  }

  /// A Sleep waiting on its question, with the computer it was asked for.
  private struct PendingSleep: Identifiable {
    let question: CloudSleepQuestion
    let instanceId: String
    let name: String
    let mac: Bool
    var id: String { "\(instanceId)|\(question.id)" }
  }

  /// A deleted computer's saved key whose replacement is still starting reads the replacement (as the chat's lines do).
  private var instance: CloudServerInstance? {
    switch subject {
    case .borrowed(let instanceId, _):
      return syncService.cloudServerInstances.first { $0.id == instanceId && !$0.isGone }
    case .lane(let fleetKey):
      return syncService.cloudServerInstance(fleetKey: fleetKey) ?? syncService.cloudLaneReplacementInstance(fleetKey: fleetKey)
    }
  }

  private var scout: BotSummary? {
    guard let fleetKey else { return nil }
    return botsStore.cloudScout(
      instanceId: instance?.id,
      machineKey: instance?.machineKey ?? syncService.cloudAccountMachineKey(fleetKey: fleetKey)
    )
  }

  private var subjectName: String {
    if isBorrowed { return "Borrowed by this chat" }
    if let name = nonEmptyTrimmed(displayName) { return name }
    if let name = nonEmptyTrimmed(instance?.laneName) { return name }
    if let name = nonEmptyTrimmed(scout?.name) { return name }
    if let name = nonEmptyTrimmed(instance?.name),
       name != "\(Brand.cloudName) computer",
       name != "\(Brand.formerName) Cloud computer" {
      return name
    }
    return instance?.laneId != nil ? "this lane" : "this computer"
  }

  /// The computer in a sentence: "the borrowed Mac", "web's computer".
  private var computerInSentence: String {
    isBorrowed ? "the \(CloudBorrowedDeleteWords.noun(mac: instance?.isMac == true))" : "\(subjectName)'s computer"
  }

  private var sheetTitle: String {
    if isBorrowed { return CloudBorrowedDeleteWords.name(mac: instance?.isMac == true) }
    return instance?.isMac == true ? CloudMacWords.name : "\(Brand.cloudName) computer"
  }

  @Environment(\.cloudLaneStatusReader) private var statusReader

  var body: some View {
    NavigationStack {
      TimelineView(.periodic(from: .now, by: 30)) { context in
        ScrollView {
          content(now: context.date)
            .padding(16)
            // A readable measure on the wide inner display; the sheet's own width on a phone.
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(sheetTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if instance?.isResting == false, problem == nil {
          ToolbarItem(placement: .topBarLeading) {
            Button {
              ADEHaptics.light()
              liveAttempt += 1
            } label: {
              Image(systemName: "arrow.clockwise")
            }
            .disabled(liveRead == .reading)
            .accessibilityLabel("Refresh")
            .accessibilityHint("Reads this computer's status again.")
          }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close")
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    // One read when it opens, per Refresh and when it wakes or rests; then the
    // status every 12 s while it shows, the app is in front and the computer
    // is on or starting. Closing the sheet, leaving the app or a rest stops it.
    .task(id: "\(instance?.id ?? "")#\(liveAttempt)#\(instance?.isResting == true)#\(scenePhase == .active)") {
      guard scenePhase == .active else { return }
      await read()
    }
    .cloudLiveStatusPoll(id: instance?.id ?? "", active: instance?.isResting == false && liveRead != .unsupported && problem == nil, immediate: false) {
      await readStatus()
    }
    .fullScreenCover(item: $macScreen) { target in
      CloudMacScreenSheet(instanceId: target.id)
    }
    .alert(CloudComputerActionWords.clearTitle(isBorrowed ? computerInSentence : subjectName), isPresented: $confirmClear) {
      Button("Clear caches") { clearCaches() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(CloudComputerActionWords.clearBody(awake: true))
    }
    .alert(
      CloudComputerActionWords.freeTitle(subjectName, mac: instance?.isMac == true),
      isPresented: $confirmFree
    ) {
      Button(CloudComputerActionWords.freeButton(mac: instance?.isMac == true)) { freeComputer() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(CloudComputerActionWords.freeBody(mac: instance?.isMac == true, awake: instance?.isAwake == true))
    }
    .alert(
      sleepAsk?.question.title ?? "",
      isPresented: Binding(get: { sleepAsk != nil }, set: { if !$0 { sleepAsk = nil } }),
      presenting: sleepAsk
    ) { ask in
      Button(ask.question.confirmLabel) { sleepNow(instanceId: ask.instanceId, name: ask.name, mac: ask.mac) }
      Button("Cancel", role: .cancel) {}
    } message: { ask in
      Text(ask.question.message)
    }
    // Delete anyway loses work, so it is always behind one confirm (desktop's `cloudIdleHeld`).
    .alert(
      heldDeleteAsk?.words.confirmTitle ?? "",
      isPresented: Binding(get: { heldDeleteAsk != nil }, set: { if !$0 { heldDeleteAsk = nil } }),
      presenting: heldDeleteAsk
    ) { ask in
      // From `ask`: SwiftUI can clear the state before it runs the button.
      Button(CloudIdleHeldWords.confirmLabel, role: .destructive) { deleteHeld(instanceId: ask.instanceId, words: ask.words) }
      Button("Cancel", role: .cancel) {}
    } message: { ask in
      Text(cloudHeldDeleteBody(ask.words, instanceId: ask.instanceId, sync: syncService))
    }
    .alert(
      "Delete this chat's \(CloudBorrowedDeleteWords.noun(mac: instance?.isMac == true))?",
      isPresented: $confirmDeleteBorrowed
    ) {
      Button(CloudBorrowedDeleteWords.button(mac: instance?.isMac == true), role: .destructive) {
        if let current = instance { deleteBorrowed(current) }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(CloudBorrowedDeleteWords.message(stays: CloudBorrowedDeleteWords.chatStays(ownComputer: chatComputer)))
    }
    .sheet(isPresented: $cloudPageOpen) {
      CloudPaneSheet(syncService: syncService)
    }
    // Change size and Delete lane open over this sheet; their toasts show here.
    .cloudLaneActionsHost()
  }

  // MARK: Reads

  /// The status alone, for the 12 s refresh: a failure keeps the last answer
  /// on screen. A status that says it rests reads the account's list again,
  /// so the card (and what its buttons do) follows. A server with no status
  /// route ends the refresh.
  private func readStatus() async -> CloudLivePollNext {
    guard let current = instance, !current.isResting, let calls = await statusReader.calls(syncService) else { return .again }
    do {
      let next = try await calls.status(current.id)
      guard !Task.isCancelled else { return .again }
      if next != live { live = next }
      liveRead = .read
      // Only a status that says it rests: a waking computer reads it on its own.
      if let status = next.status, ["sleeping", "asleep", "stopped", "stopping", "deleted"].contains(status) {
        syncService.refreshCloudServerIfStale(force: true)
      }
    } catch CloudServerClient.Failure.noAccess {
      liveRead = .unsupported
      return .stop
    } catch {
      if !Task.isCancelled { CloudPollFailures.report(error, area: "cloud.lane_status") }
    }
    return .again
  }

  /// Once per open (and per Try again): the account's list if stale, the
  /// status read (for awake/waking computers only) and the account's moves.
  /// None of them wakes the computer.
  private func read() async {
    guard let current = instance else { return }
    let instanceId = current.id
    guard let calls = await statusReader.calls(syncService) else {
      liveRead = current.isResting ? .unsupported : .failed
      return
    }
    if current.isResting {
      // Resting computers have no live status endpoint to query; skip it so an
      // asleep computer never shows "Couldn't load this computer's status".
      live = nil
      liveRead = .unsupported
    } else {
      liveRead = .reading
      do {
        live = try await calls.status(instanceId)
        liveRead = .read
      } catch CloudServerClient.Failure.noAccess {
        // An older server has no status route: today's facts, no failure line.
        liveRead = .unsupported
      } catch {
        if Task.isCancelled { return }
        CrashReporting.breadcrumb("cloud.lane_status", message: "status_read_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
        liveRead = .failed
      }
    }
    do {
      let latest = cloudMove(of: instanceId, in: try await calls.moves())
      move = latest?.isSettled == false ? latest : nil
    } catch {
      CrashReporting.breadcrumb("cloud.lane_status", message: "moves_read_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
    }
  }

  /// The lane's setup while a launch still sets it up: the step it is on, in
  /// the launch page's words (an account read, no pin, no wake); nil
  /// otherwise. Desktop adds the checkout's percent; the account's launch
  /// record carries no percent, so the phone names the step only.
  private func setupLine(_ instance: CloudServerInstance) -> String? {
    let entry = launches.entries.first { entry in
      guard entry.inProgress, entry.record?.reachedRunning != true else { return false }
      if entry.record?.instanceId == instance.id { return true }
      guard let laneId = instance.laneId else { return false }
      return (entry.laneId ?? entry.record?.laneId) == laneId
    }
    guard let entry else { return nil }
    return workCloudLaunchStatusLine(entry, providerLabel: workCloudLaunchProviderLabel(entry, catalog: launches.catalog))
  }

  // MARK: Content

  private func shownPower(_ instance: CloudServerInstance?, state: CloudLaneState?, computer: CloudLaneComputerWords) -> CloudLanePower? {
    guard isBorrowed else {
      return cloudLanePower(state: state, computer: computer, stopAsked: sleeps.isAsked(instance?.id))
    }
    return instance.map {
      cloudBorrowedPower(
        instance: $0,
        stopAsked: sleeps.isAsked($0.id),
        wakingAsked: wakingBorrowed,
        signingIn: computerActions.isSigningIn($0.id)
      )
    }
  }

  @ViewBuilder
  private func content(now: Date) -> some View {
    let instance = instance
    let state = fleetKey.flatMap { cloudLaneState(fleetKey: $0, sync: syncService, store: store) }
    let computer = CloudLaneComputerWords(instance)
    let power = shownPower(instance, state: state, computer: computer)
    VStack(alignment: .leading, spacing: 14) {
      if let problem {
        VStack(alignment: .leading, spacing: 0) {
          lineView(CloudLaneStatusLine(key: "problem", text: problem, tone: .warn))
            .padding(ADEKit.inset)
          if problemRetry {
            ADESettingsHairline()
            actionRow("Try again", symbol: "arrow.clockwise") { wake() }
          }
        }
        .adeKitCard(padding: nil)
      } else if let power, let instance {
        let model = cloudLaneStatusModel(
          power: power,
          instance: instance,
          live: live,
          account: store.account,
          adWords: CloudAdPriceWords(store.account),
          now: now.timeIntervalSince1970 * 1000,
          job: isBorrowed ? nil : cloudLaneMoveLine(move, laneName: subjectName, tiers: store.allSizes),
          setup: isBorrowed ? nil : setupLine(instance),
          timeText: { Date(timeIntervalSince1970: $0 / 1000).formatted(date: .omitted, time: .shortened) },
          inChat: !inTerminal || trackedCli,
          isBorrowed: isBorrowed,
          chatRunsOnCloudComputer: chatRunsOnCloudComputer
        )
        machineCard(model, power: power, instance: instance, macPhase: computer.macPhase)
        actions(model, power: power, instance: instance)
      } else if isBorrowed {
        VStack(alignment: .leading, spacing: 0) {
          lineView(CloudLaneStatusLine(
            key: "borrowed",
            text: "This borrowed computer was deleted.",
            detail: CloudBorrowedDeleteWords.chatStays(ownComputer: chatComputer)
          ))
          .padding(ADEKit.inset)
        }
        .adeKitCard(padding: nil)
      } else if !AccountService.shared.isSignedIn {
        VStack(alignment: .leading, spacing: 0) {
          lineView(CloudLaneStatusLine(
            key: "signed-out",
            text: "Signed out of \(Brand.name)",
            tone: .warn,
            detail: "Sign in to \(Brand.name) in Settings to see or manage this \(Brand.cloudName) computer."
          ))
          .padding(ADEKit.inset)
        }
        .adeKitCard(padding: nil)
      } else if case .wakeFailed(let message)? = state {
        CloudLaneStateCard(kind: .wakeFailed(message)) { wake() }
      } else if case .refused(let message)? = state {
        CloudLaneStateCard(kind: .refused(message)) { cloudPageOpen = true }
      } else if case .deleted? = state {
        CloudLaneStateCard(kind: .deleted) { cloudPageOpen = true }
      } else if syncService.cloudServerLastReadFailed {
        CloudLaneStateCard(kind: .offline) {
          Task {
            await syncService.refreshCloudServerInstances()
            liveAttempt += 1
          }
        }
      } else {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Reading its status…").font(.subheadline).foregroundStyle(ADEColor.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(ADEKit.inset)
        .adeKitCard(padding: nil)
      }
    }
  }

  /// The machine card, top to bottom. At the half-height sheet: the hero,
  /// the dock, the meters and the cost tiles. Dragged up: when work stops,
  /// the alerts, what uses the disk, the files git ignores and the inspector.
  @ViewBuilder
  private func machineCard(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> some View {
    let meters = power == .awake ? cloudTelemetryMeters(live: live, instance: instance, isMac: model.isMac) : []
    CloudMachineHeroCard(
      hero: CloudMachineHero(
        kind: model.isMac ? .mac : .linux,
        tierId: model.tierId,
        title: model.identity,
        subtitle: subjectName,
        stateText: model.stateText,
        stateTone: model.setup != nil ? .warn : power.tone,
        run: model.run,
        agentsLit: model.agentsLit,
        // Awake, the price is the Rate now tile; otherwise (a Mac starting or
        // stopping) the hero says what it costs now, then when on.
        note: power == .awake ? model.price?.why : model.price.map { [$0.text, $0.why].compactMap { $0 }.joined(separator: " ") }
      ),
      // Beside a price only: ads change what it costs while it is on (not for a second computer of a cloud chat).
      manageAds: !(isBorrowed && chatRunsOnCloudComputer) && model.price != nil && CloudAdPriceWords(store.account) != nil ? { cloudPageOpen = true } : nil
    )
    .adeInspectable("CloudLane.Status")
    dock(model, power: power, instance: instance, macPhase: macPhase)
    if isBorrowed {
      lineView(CloudLaneStatusLine(
        key: "borrowed",
        text: cloudBorrowedWhyLine(isMac: model.isMac, chatRunsOnCloudComputer: chatRunsOnCloudComputer)
      ))
      .adeKitCard()
    }
    if model.resting, !model.restingLines.isEmpty {
      restingLinesView(model.restingLines, drive: model.isMac ? vaultedDriveLine(instance) : nil)
        .adeKitCard()
    }
    if model.isMac, power == .waking || power == .stopping, let step = CloudMacLifecycleStep(moving: power == .stopping ? .stopping : macPhase) {
      CloudMacLifecycleRail(step: step)
        .padding(.vertical, 2)
        .adeKitCard()
    }
    if model.setup != nil || model.job != nil {
      VStack(alignment: .leading, spacing: 8) {
        if let setup = model.setup { lineView(CloudLaneStatusLine(key: "setup", text: setup)) }
        if let job = model.job { lineView(job) }
      }
      .adeKitCard()
    }
    if !meters.isEmpty { CloudTelemetryStrip(meters: meters) }
    if !model.costTiles.isEmpty { CloudTelemetryStrip(meters: model.costTiles) }
    if !model.facts.isEmpty || model.workLine != nil {
      VStack(alignment: .leading, spacing: 10) {
        ForEach(model.facts) { fact in
          VStack(alignment: .leading, spacing: 1) {
            Text(fact.label).font(.caption).foregroundStyle(ADEColor.textMuted)
            Text(fact.text)
              .font(.subheadline)
              .foregroundStyle(toneColor(fact.tone) ?? ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
          }
          .accessibilityElement(children: .combine)
        }
        if let work = model.workLine { lineView(work) }
      }
      .adeKitCard()
    }
    if !model.resting, !model.restingLines.isEmpty {
      restingLinesView(model.restingLines, drive: nil).adeKitCard()
    }
    if !model.alerts.isEmpty || (liveRead == .failed && !model.resting) {
      VStack(alignment: .leading, spacing: 10) {
        ForEach(model.alerts) { lineView($0) }
        if liveRead == .failed, !model.resting {
          HStack(spacing: 6) {
            Text("Couldn't load this computer's status")
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
            Button("Try again") { liveAttempt += 1 }
              .font(.caption.weight(.semibold))
              .buttonStyle(.borderless)
              .tint(ADEColor.accent)
          }
        }
      }
      .adeKitCard()
    }
    if !model.isMac { diskCard(instance, power: power) }
    CloudIgnoredFilesCard(ignored: instance.ignoredFiles)
    inspector(model, instance: instance, macPhase: macPhase, meters: meters)
  }

  /// A stopped Mac's drive: "Drive vaulted · 7.5 of 20 GB saved".
  private func vaultedDriveLine(_ instance: CloudServerInstance) -> CloudLaneStatusLine? {
    guard let drive = instance.mac?.drive, drive.sizeGb > 0 else { return nil }
    let used = drive.usedGb.map { "\(cloudGbText($0)) of " } ?? ""
    return CloudLaneStatusLine(key: "vaulted", text: "Drive vaulted · \(used)\(cloudGbText(drive.sizeGb)) GB saved")
  }

  /// The dock under the hero, in equal widths (desktop's). Linux: Resize, Grow
  /// disk, then Sleep or Wake. A Mac: View screen, then Stop or Start.
  @ViewBuilder
  private func dock(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> some View {
    let powerButton = powerAction(model, power: power, instance: instance, macPhase: macPhase)
    let resize = !instance.isMac && instance.allows("resize") && !model.changing
    let grow = !instance.isMac && instance.allows("disk_grow") && !model.changing && canGrowDisk(instance)
    let screen = instance.isMac && power == .awake
    let count = [resize, grow, screen, powerButton != nil].filter { $0 }.count
    let compact = count > 2
    if count > 0 {
      let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: compact ? 8 : 10))
      layout {
        if screen {
          CloudThumbButton(title: "View screen", symbol: "display", prominent: true) {
            ADEHaptics.light()
            macScreen = CloudMacScreenTarget(id: instance.id)
          }
        }
        if resize {
          CloudThumbButton(title: "Resize", symbol: "arrow.up.left.and.arrow.down.right", compact: compact) {
            ADEHaptics.light()
            CloudLaneActions.shared.manageComputer(instanceId: instance.id)
          }
          .accessibilityHint("Opens this computer's page with its sizes.")
        }
        if grow {
          CloudThumbButton(title: "Grow disk", symbol: "externaldrive.badge.plus", compact: compact) {
            ADEHaptics.light()
            CloudLaneActions.shared.manageComputer(instanceId: instance.id)
          }
          .accessibilityHint("Opens this computer's page, where its disk grows.")
        }
        if let powerButton {
          CloudThumbButton(title: powerButton.title, symbol: powerButton.symbol, busy: powerButton.busy, compact: compact, action: powerButton.run)
        }
      }
    }
  }

  /// A bigger disk exists for its size: the page offers Grow disk only then.
  private func canGrowDisk(_ instance: CloudServerInstance) -> Bool {
    guard let resources = instance.resources,
          let tier = cloudPhoneTier(type: instance.type, cpu: resources.cpu, memoryGb: resources.memory, in: store.allSizes),
          let maxGb = tier.diskMaxGb else { return false }
    let step = store.account?.catalog?.diskStepGb ?? CloudMachineCardLimits.defaultDiskStepGb
    return !cloudDiskGrowSizes(currentGb: resources.disk, maxGb: maxGb, stepGb: step).isEmpty
  }

  /// What uses the disk, as the computer last measured it: one bar in parts
  /// and an even legend, with Clear on the caches while the computer is on
  /// (it never wakes one).
  @ViewBuilder
  private func diskCard(_ instance: CloudServerInstance, power: CloudLanePower) -> some View {
    if let usage = instance.diskUsage, !usage.items.isEmpty {
      let parts = cloudDiskLegend(usage, limitGb: instance.resources?.disk ?? usage.totalGb)
      // On by the account's list and, when read, by the computer's own status.
      let on = power == .awake && (live?.status.map { $0 == "running" } ?? true)
      let canClear = on && usage.items.contains { $0.clearable == true }
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .firstTextBaseline) {
          Text("What uses the disk").font(.subheadline.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          Text("Measured \(cloudAgo(usage.measuredAt, now: Date()))")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
        CloudDiskLegendView(
          parts: parts,
          clear: canClear && (clearing || !computerActions.isRunning(instance.id)) ? { confirmClear = true } : nil,
          clearing: clearing
        )
      }
      .adeKitCard()
    }
  }

  /// "Machine inspector": the facts behind the card, the ids to copy, and two
  /// power moves (copy diagnostics, free the computer and keep the lane).
  private func inspector(_ model: CloudLaneStatusModel, instance: CloudServerInstance, macPhase: CloudMacPhase?, meters: [CloudTelemetryMeter]) -> some View {
    let facts = cloudLiveInspectorFacts(live: live, instance: instance, now: Date())
    let running = computerActions.isRunning(instance.id)
    return CloudInspectorDisclosure(title: "Machine inspector", open: $inspectorOpen) {
      VStack(alignment: .leading, spacing: 12) {
        if !model.details.isEmpty {
          VStack(alignment: .leading, spacing: 8) { ForEach(model.details) { lineView($0) } }
        }
        CloudInspectorGrid(facts: facts) { fact in
          CloudLaneActions.shared.toast = ADEToastMessage(text: "\(fact.label) copied", kind: .success)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.bottom, 12)
      ADESettingsHairline()
      actionRow("Copy diagnostics", symbol: "doc.on.clipboard", hint: "Copies a short summary of this computer to share with support.") {
        copyDiagnostics(model, meters: meters, facts: facts)
      }
      if instance.laneId != nil, macPhase != .driveLost, !model.changing {
        ADESettingsHairline()
        actionRow(
          running ? "Working…" : (model.isMac ? "Delete the Mac (keep lane)" : "Free computer (keep lane)"),
          symbol: "shippingbox",
          hint: "Pushes the lane's work to GitHub, then removes the computer. The lane and its chats stay.",
          disabled: running
        ) { confirmFree = true }
      }
    }
  }

  private func copyDiagnostics(_ model: CloudLaneStatusModel, meters: [CloudTelemetryMeter], facts: [CloudInspectorFact]) {
    let subjectLine = instance?.laneId != nil ? "Lane: \(subjectName)" : "Computer: \(subjectName)"
    var lines = ["\(Brand.cloudName) computer: \(model.identity)", "State: \(model.stateText)", subjectLine]
    if let run = model.run { lines.append("Run: \(run)") }
    for meter in meters + model.costTiles { lines.append("\(meter.label): \(meter.value)\(meter.detail.map { " \($0)" } ?? "")") }
    for fact in model.facts { lines.append("\(fact.label): \(fact.text)") }
    for alert in model.alerts { lines.append("Alert: \(alert.text)") }
    for fact in facts { lines.append("\(fact.label): \(fact.value)") }
    UIPasteboard.general.string = lines.joined(separator: "\n")
    ADEHaptics.success()
    CloudLaneActions.shared.toast = ADEToastMessage(text: "Diagnostics copied", kind: .success, detail: "Paste them into a message to support.")
  }

  private func restingLinesView(_ lines: [CloudLaneStatusLine], drive: CloudLaneStatusLine?) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if let drive { lineView(drive) }
      ForEach(lines) { line in
        VStack(alignment: .leading, spacing: 1) {
          Text(line.text)
            .font(.subheadline)
            .foregroundStyle(toneColor(line.tone) ?? ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          if let detail = line.detail {
            Text(detail)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .accessibilityElement(children: .combine)
      }
    }
  }

  private func lineView(_ line: CloudLaneStatusLine) -> some View {
    CloudLaneStatusLineRow(line: line)
  }

  private func toneColor(_ tone: CloudLaneStatusLine.Tone?) -> Color? {
    CloudLaneStatusLineRow.toneColor(tone)
  }

  // MARK: Actions

  /// Wake, start, sleep or stop: the one action that changes the state.
  private struct PowerAction {
    let title: String
    let symbol: String
    var busy = false
    let run: () -> Void
  }

  private func powerAction(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> PowerAction? {
    let mac = instance.isMac
    // It lost its DAEX sign-in: that comes first, awake or not. Nil: it is signed in.
    var signingIn: Bool?
    if isBorrowed {
      if instance.signedOut && instance.unavailable == nil { signingIn = computerActions.isSigningIn(instance.id) }
    } else if let fleetKey, case .signedOut(let running)? = cloudLaneState(fleetKey: fleetKey, sync: syncService, store: store) {
      signingIn = running
    }
    if let signingIn {
      return PowerAction(
        title: signingIn ? "Signing in…" : CloudMacWords.signInLabel,
        symbol: "person.crop.circle.badge.checkmark",
        busy: computerActions.isRunning(instance.id)
      ) { wake() }
    }
    // A Mac starts again with its drive; a lost drive can't, and one the server can't start now offers no start.
    let startable = !deletingBorrowed && (mac
      ? (power == .asleep || (macPhase == .startFailed && power == .trouble)) && instance.unavailable == nil
      : power == .asleep)
    if startable {
      let title = mac ? (macPhase == .startFailed ? "Couldn't start · Try again" : "Start the Mac") : "Wake now"
      return PowerAction(title: title, symbol: mac ? "play.circle" : "sun.max") { wake() }
    }
    if power == .waking {
      return PowerAction(title: "\(power.text(macPhase: macPhase, updating: instance.isUpdating))…", symbol: "sun.horizon", busy: true) {}
    }
    // A Mac also stops on its own a few minutes after work ends; "Stop now" saves its drive at once.
    if !deletingBorrowed, power == .awake, !model.changing {
      return PowerAction(title: mac ? "Stop now" : "Sleep now", symbol: mac ? "stop.circle" : "moon") { askSleep(instance) }
    }
    return nil
  }

  @ViewBuilder
  private func actions(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance) -> some View {
    let idle = store.deletingSoon(instanceId: instance.id)
    let rows: [AnyView] = {
      var rows: [AnyView] = []
      if idle != nil {
        let when = idle.map { cloudIdleCleanupWhen($0.deletesAt, now: Date().timeIntervalSince1970 * 1000) } ?? "deleted soon"
        rows.append(AnyView(actionRow(keeping ? "Keeping…" : "Keep this computer", symbol: "clock.arrow.circlepath", hint: "Otherwise it is \(when) because it isn't used.", disabled: keeping || deletingHeld) { keep(instance) }))
      }
      // Kept after a failed save: desktop's "Delete anyway" (an account call, no wake).
      if let idle, let held = CloudIdleHeldWords(idle, now: Date().timeIntervalSince1970 * 1000) {
        rows.append(AnyView(actionRow(deletingHeld ? "Deleting…" : "Delete anyway", symbol: "trash", tone: .crit, hint: held.title, disabled: keeping || deletingHeld) {
          heldDeleteAsk = (instance.id, held)
        }))
      }
      rows.append(AnyView(actionRow("\(Brand.cloudName) page", symbol: "arrow.up.forward.app", hint: "Disk, credits and more on the \(Brand.cloudName) page.") {
        cloudPageOpen = true
      }))
      return rows
    }()
    VStack(alignment: .leading, spacing: 14) {
      VStack(spacing: 0) {
        ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
          if index > 0 { ADESettingsHairline() }
          row
        }
      }
      .adeKitCard(padding: nil)
      // An account delete: no wake, so it works on an asleep computer too.
      if isBorrowed {
        actionRow(
          deletingBorrowed ? "Deleting…" : CloudBorrowedDeleteWords.button(mac: instance.isMac),
          symbol: "trash",
          tone: .crit,
          disabled: deletingBorrowed || computerActions.isRunning(instance.id)
        ) {
          confirmDeleteBorrowed = true
        }
        .adeKitCard(padding: nil)
      } else if let laneId = instance.laneId {
        actionRow("Delete lane", symbol: "trash", tone: .crit) {
          CloudLaneActions.shared.delete(CloudLaneDeleteTarget(
            instanceId: instance.id,
            accountMachineKey: instance.machineKey,
            laneId: laneId,
            laneName: subjectName,
            unpushed: instance.laneWork?.unpushed,
            onDeleted: { dismiss() }
          ))
        }
        .adeKitCard(padding: nil)
      }
    }
  }

  private func actionRow(_ title: String, symbol: String, tone: ADEKitTone = .neutral, hint: String? = nil, disabled: Bool = false, action: @escaping () -> Void) -> some View {
    CloudLaneActionRow(title: title, symbol: symbol, tone: tone, hint: hint, disabled: disabled, action: action)
  }

  /// A doing action: wakes the lane's computer through the chat's own path
  /// (it also connects the chat), or starts a borrowed computer directly on the
  /// account server. A failure shows as the wake-failed line or a toast.
  private func wake() {
    ADEHaptics.light()
    let sync = syncService
    guard let fleetKey else {
      guard let current = instance, !wakingBorrowed else { return }
      if current.signedOut {
        Task { @MainActor in
          _ = await signInCloudComputerAgain(current, sync: sync)
        }
        return
      }
      wakingBorrowed = true
      let instanceId = current.id
      let mac = current.isMac
      let sendsAdStart = !chatRunsOnCloudComputer
      Task { @MainActor in
        defer { wakingBorrowed = false }
        if sendsAdStart {
          await cloudNotePersonStart(instanceId: instanceId)
        }
        guard let outcome = await CloudComputerActions.shared.run(instanceId: instanceId, using: sync, { client in
          _ = try await client.start(instanceId: instanceId)
          return CloudComputerOutcome(ok: true, message: "")
        }) else { return }
        if !outcome.ok {
          ADEHaptics.error()
          CloudLaneActions.shared.toast = ADEToastMessage(
            text: mac ? "Couldn't start this borrowed Mac" : "Couldn't wake this borrowed computer",
            kind: .failure,
            detail: cloudPhoneWords(outcome.message) ?? "\(Brand.cloudName) couldn't do that."
          )
        } else {
          ADEHaptics.success()
        }
        await sync.refreshCloudServerInstances()
      }
      return
    }
    dismiss()
    wakeCloudLaneComputer(fleetKey: fleetKey, sync: sync)
  }

  /// Stops and deletes a borrowed computer on the account server after the person confirms.
  private func deleteBorrowed(_ current: CloudServerInstance) {
    guard !deletingBorrowed else { return }
    deletingBorrowed = true
    let instanceId = current.id
    let mac = current.isMac
    let sync = syncService
    Task { @MainActor in
      defer { deletingBorrowed = false }
      guard let outcome = await CloudComputerActions.shared.run(instanceId: instanceId, using: sync, { client in
        try await cloudDeleteComputer(instanceId: instanceId, machineKey: current.machineKey, isBorrowed: true, client: client)
      }) else { return }
      if outcome.ok {
        ADEHaptics.success()
        CloudLaneActions.shared.deleted(instanceId: instanceId)
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: mac ? "Deleted borrowed Mac" : "Deleted borrowed computer",
          kind: .success,
          detail: outcome.message
        )
        await sync.refreshCloudServerInstances()
        dismiss()
      } else {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: mac ? "Couldn't delete borrowed Mac" : "Couldn't delete borrowed computer",
          kind: .failure,
          detail: cloudPhoneWords(outcome.message) ?? "\(Brand.cloudName) couldn't do that."
        )
      }
    }
  }

  /// Sleep asks first while work runs there (desktop's `confirmCloudSleep`):
  /// this chat's turn, or what the computer's status read says runs on it. A
  /// terminal asks while its session is open. The count is known only when
  /// the status read answered: with no answer, another chat may run there,
  /// so it is 1 while this chat's turn runs and unknown (it asks) otherwise.
  private func askSleep(_ instance: CloudServerInstance) {
    let mac = instance.isMac
    let turn = turnRunning == true ? 1 : 0
    let running: Int?
    if inTerminal {
      running = 1
    } else if liveRead == .read, let agents = cloudRunningCount(live) {
      running = max(agents, turn)
    } else {
      running = turn == 1 ? 1 : nil
    }
    if let question = cloudSleepQuestion(running: running, what: inTerminal ? .session : .chats, mac: mac) {
      sleepAsk = PendingSleep(question: question, instanceId: instance.id, name: subjectName, mac: mac)
    } else {
      sleepNow(instanceId: instance.id, name: subjectName, mac: mac)
    }
  }

  /// The sheet closes; the mark reads going to sleep from now, and the toast says how it went.
  private func sleepNow(instanceId: String, name: String, mac: Bool) {
    ADEHaptics.light()
    let sync = syncService
    let borrowed = isBorrowed
    dismiss()
    Task { @MainActor in
      await CloudLaneSleepRequests.shared.sleep(instanceId: instanceId, name: name, mac: mac, isBorrowed: borrowed, using: sync)
    }
  }

  /// "Delete anyway": the account deletes a computer kept after a failed
  /// save, with no wake; the sheet closes on success.
  private func deleteHeld(instanceId: String, words: CloudIdleHeldWords) {
    guard !deletingHeld else { return }
    deletingHeld = true
    Task { @MainActor in
      let failure = await store.deleteHeld(instanceId: instanceId, keepLane: words.hasLane, using: syncService)
      deletingHeld = false
      if let failure {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't delete \(words.subject)", kind: .failure, detail: failure)
      } else {
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(text: words.deletedTitle, kind: .success, detail: words.deletedDetail)
        dismiss()
      }
    }
  }

  /// Clear caches on a computer that is on (the button shows only then, so it
  /// never wakes one); the toast says what it freed. One action per computer
  /// across every screen.
  private func clearCaches() {
    guard let instance else { return }
    let instanceId = instance.id
    let name = isBorrowed ? computerInSentence : subjectName
    let sync = syncService
    clearing = true
    Task { @MainActor in
      defer { clearing = false }
      guard let outcome = await CloudComputerActions.shared.run(instanceId: instanceId, using: sync, { await $0.clearCaches(instanceId: instanceId, wake: false) }) else { return }
      if outcome.ok { ADEHaptics.success() } else { ADEHaptics.error() }
      CloudLaneActions.shared.toast = ADEToastMessage(
        text: outcome.ok ? "Cleared caches on \(name)" : "Couldn't clear caches on \(name)",
        kind: outcome.ok ? .success : .failure,
        detail: cloudPhoneWords(outcome.message)
      )
      await sync.refreshCloudServerInstances()
    }
  }

  /// "Free computer (keep lane)": the work is pushed, the computer goes, the
  /// lane and its chats stay (`freeLane`). The sheet closes when it worked.
  private func freeComputer() {
    guard let instance else { return }
    let instanceId = instance.id
    let mac = instance.isMac
    let name = subjectName
    let sync = syncService
    Task { @MainActor in
      guard let outcome = await CloudComputerActions.shared.run(instanceId: instanceId, using: sync, { await $0.freeLane(instanceId: instanceId) }) else { return }
      if outcome.ok {
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(text: CloudComputerActionWords.freed(name, mac: mac), kind: .success, detail: CloudComputerActionWords.freedDetail(mac: mac))
        dismiss()
      } else {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: CloudComputerActionWords.kept(name, mac: mac), kind: .failure, detail: cloudPhoneWords(outcome.message))
      }
      await sync.refreshCloudServerInstances()
    }
  }

  /// "Keep this computer": the server restarts its idle clock, with no wake.
  private func keep(_ instance: CloudServerInstance) {
    guard !keeping else { return }
    keeping = true
    let instanceId = instance.id
    let name = computerInSentence
    Task { @MainActor in
      let failure = await store.keep(instanceId: instanceId, using: syncService)
      keeping = false
      if let failure {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't keep \(name)", kind: .failure, detail: failure)
      } else {
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Kept \(name)", kind: .success, detail: "It stays. Its unused days start over.")
      }
    }
  }
}
