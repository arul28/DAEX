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
  func sleep(instanceId: String, name: String, mac: Bool, using sync: SyncService) async {
    guard !asked.contains(instanceId) else { return }
    asked.insert(instanceId)
    defer { asked.remove(instanceId) }
    let actions = CloudLaneActions.shared
    let failed = mac ? "Couldn't stop \(name)'s Mac" : "Couldn't put \(name)'s computer to sleep"
    guard let client = await sync.cloudServerClient() else {
      ADEHaptics.error()
      actions.toast = ADEToastMessage(text: failed, kind: .failure, detail: "Sign in to \(Brand.name), then try again.")
      return
    }
    do {
      try await client.sleep(instanceId: instanceId)
      ADEHaptics.success()
      actions.toast = ADEToastMessage(text: mac ? "\(name)'s Mac is stopping. Its drive is saved." : "\(name)'s computer is going to sleep.", kind: .info)
    } catch {
      CrashReporting.breadcrumb("cloud.lane_status", message: "sleep_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      ADEHaptics.error()
      actions.toast = ADEToastMessage(text: failed, kind: .failure, detail: cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't do that.")
    }
    await sync.refreshCloudServerInstances()
  }
}

/// A cloud lane's computer in a chat's or terminal's header, as the desktop
/// header's cloud button shows it: its mark says awake, asleep, waking, going
/// to sleep or needs a look, with a warning dot while the idle cleanup plans
/// to delete it. A tap opens `CloudLaneStatusSheet`. Reading it never wakes
/// anything; a failed wake, a refusal or a deleted computer stay lines at the
/// top (`CloudLaneStateLines`), so this shows nothing for those, except in a
/// terminal, where no such lines show.
struct CloudLaneHeaderStateButton: View {
  let fleetKey: String?
  /// On the side rail's toolbar (a labelled item), not the glass header.
  var inToolbar = false
  /// In a terminal's top bar: a message there doesn't wake the computer, and
  /// no state lines show a failed wake or a refusal, so the button does.
  var inTerminal = false
  /// This chat's turn runs now, so Sleep asks first. Nil: the caller can't
  /// tell; the computer's status read decides, and with no answer it asks.
  var turnRunning: Bool? = nil
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = AccountCloudStore.shared
  @ObservedObject private var sleeps = CloudLaneSleepRequests.shared
  @State private var open = false
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  private var syncService: SyncService { syncPublishes.service }

  /// A wide header has room for the words ("Linux · Awake"); a narrow one,
  /// or the largest text sizes, keep the round mark with its dot.
  private var showsPill: Bool {
    horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
  }

  private struct Shown {
    let word: String
    let symbol: String
    let dim: Bool
    let mac: Bool
    /// Status dot color on the header cloud badge; nil hides the dot.
    var dotColor: Color? = nil
    /// Active wake/start in progress: shows a subtle spinner badge.
    var waking = false
    /// Trouble state (failed wake, refusal, unavailable, drive lost).
    var trouble = false
    /// The server's sentence for a failed wake or a refusal (terminal only).
    var problem: String? = nil
    var retry = false
  }

  private var shown: Shown? {
    let state = cloudLaneState(fleetKey: fleetKey, sync: syncService, store: store)
    let instance = syncService.cloudServerInstance(fleetKey: fleetKey)
    let computer = CloudLaneComputerWords(instance)
    let mac = computer.macPhase != nil
    if inTerminal {
      switch state {
      case .wakeFailed(let message)?:
        return Shown(word: "Couldn't wake", symbol: "exclamationmark.icloud", dim: false, mac: mac, dotColor: ADEColor.warning, trouble: true, problem: message, retry: true)
      case .refused(let message)?:
        return Shown(word: "Refused", symbol: "exclamationmark.icloud", dim: false, mac: mac, dotColor: ADEColor.warning, trouble: true, problem: message)
      default: break
      }
    }
    guard let power = cloudLanePower(state: state, computer: computer, stopAsked: sleeps.isAsked(instance?.id)) else { return nil }
    // Keep recognizable cloud / Mac symbols in the toolbar & header (never a
    // bare Snooze moon that hides what the button controls).
    let symbol = power == .trouble ? "exclamationmark.icloud" : (mac ? "apple.logo" : "icloud")
    let dotColor: Color?
    switch power {
    case .awake: dotColor = ADEColor.success
    case .asleep, .stopping: dotColor = ADEColor.textMuted
    case .waking, .trouble: dotColor = ADEColor.warning
    }
    let word = computer.unavailable != nil && power == .trouble ? CloudMacWords.unavailableLabel : power.text(macPhase: computer.macPhase, updating: computer.updating)
    return Shown(
      word: word,
      symbol: symbol,
      dim: power == .asleep || power == .stopping,
      mac: mac,
      dotColor: dotColor,
      waking: power == .waking,
      trouble: power == .trouble
    )
  }

  var body: some View {
    if let shown, let fleetKey {
      let instance = syncService.cloudServerInstance(fleetKey: fleetKey)
      let due = store.deletingSoon(instanceId: instance?.id) != nil
      let noun = shown.mac ? CloudMacWords.name : "\(Brand.cloudName) computer"
      let accessibilityStateLabel = "\(noun), \(shown.word.lowercased())\(due ? ". Deleted soon because it isn't used" : "")"
      Group {
        if inToolbar {
          // The side rail's toolbar draws its own item.
          Button { ADEHaptics.light(); open = true } label: {
            Label("\(Brand.cloudName): \(shown.word)", systemImage: shown.symbol)
              .foregroundStyle(shown.trouble || due ? ADEColor.warning : (shown.dim ? ADEColor.textSecondary : ADEColor.textPrimary))
          }
          .accessibilityLabel(accessibilityStateLabel)
          .accessibilityHint("Shows this computer's state and actions.")
          .accessibilityIdentifier("Work.Chat.Header.CloudState")
        } else {
          Button { ADEHaptics.light(); open = true } label: {
            if showsPill {
              statePill(shown, due: due)
            } else {
              circle(shown, due: due)
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel(accessibilityStateLabel)
          .accessibilityHint("Shows this computer's state and actions.")
          .accessibilityIdentifier("Work.Chat.Header.CloudState")
        }
      }
      .sheet(isPresented: $open) {
        CloudLaneStatusSheet(
          fleetKey: fleetKey,
          inTerminal: inTerminal,
          turnRunning: turnRunning,
          problem: shown.problem,
          problemRetry: shown.retry
        )
      }
    }
  }

  /// The glass pill: the kind's mark, "Linux · Awake", the state dot.
  private func statePill(_ shown: Shown, due: Bool) -> some View {
    HStack(spacing: 7) {
      Group {
        if shown.trouble {
          Image(systemName: shown.symbol).font(.system(size: 14, weight: .semibold)).foregroundStyle(ADEColor.warning)
        } else if shown.mac {
          Image(systemName: "apple.logo").font(.system(size: 14, weight: .semibold)).foregroundStyle(ADEColor.textPrimary)
        } else {
          CloudLogo(size: 12)
        }
      }
      .opacity(shown.dim ? 0.6 : 1)
      Text("\(shown.mac ? "Mac" : "Linux") · \(shown.word)")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(shown.dim ? ADEColor.textSecondary : ADEColor.textPrimary)
        .lineLimit(1)
      if shown.waking {
        Image(systemName: "ellipsis").font(.caption.weight(.bold)).foregroundStyle(ADEColor.warning)
      } else if let dotColor = shown.dotColor, !shown.trouble {
        Circle().fill(dotColor).frame(width: 7, height: 7)
      }
      if due {
        Image(systemName: "exclamationmark.circle.fill").font(.caption).foregroundStyle(ADEColor.warning)
      }
    }
    .padding(.horizontal, 14)
    .frame(height: 44)
    .fixedSize()
    .contentShape(Capsule())
    .workChatGlass(in: Capsule(style: .continuous), interactive: true)
  }

  /// The round mark with its state dot, for a narrow header.
  private func circle(_ shown: Shown, due: Bool) -> some View {
    Group {
      if shown.trouble {
        WorkChatGlassCircleLabel(systemName: shown.symbol, glyphSize: 16, tint: ADEColor.warning)
      } else if shown.mac {
        WorkChatGlassCircleLabel(systemName: "apple.logo", glyphSize: 16, tint: shown.dim ? ADEColor.textSecondary : ADEColor.textPrimary)
      } else {
        CloudLogo(size: 16)
          .opacity(shown.dim ? 0.55 : 1)
          .frame(width: 44, height: 44)
          .contentShape(Circle())
          .workChatGlass(in: Circle(), interactive: true)
      }
    }
    .overlay(alignment: .bottomTrailing) {
      if shown.waking {
        ProgressView()
          .controlSize(.mini)
          .scaleEffect(0.7)
          .offset(x: -5, y: -5)
          .accessibilityHidden(true)
      } else if let dotColor = shown.dotColor, !shown.trouble {
        Circle()
          .fill(dotColor)
          .frame(width: 7, height: 7)
          .offset(x: -7, y: -7)
          .accessibilityHidden(true)
      }
    }
    .overlay(alignment: .topTrailing) {
      if due {
        Circle().fill(ADEColor.warning).frame(width: 8, height: 8).offset(x: -6, y: 6).accessibilityHidden(true)
      }
    }
  }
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
  let fleetKey: String
  var inTerminal = false
  var turnRunning: Bool? = nil
  /// A failed wake or a refusal the terminal's button shows.
  var problem: String? = nil
  var problemRetry = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = AccountCloudStore.shared
  @ObservedObject private var sleeps = CloudLaneSleepRequests.shared
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var syncService: SyncService { syncPublishes.service }

  @Environment(\.scenePhase) private var scenePhase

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
  /// A Cloud Mac's screen, over the sheet.
  @State private var macScreenOpen = false
  @State private var confirmClear = false
  @State private var clearing = false
  @State private var confirmFree = false
  @State private var freeing = false

  /// While open, the app in front and the computer awake or starting, the
  /// status is read again this often. Nothing reads while it rests.
  static let liveRefreshSeconds: Double = 12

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
    syncService.cloudServerInstance(fleetKey: fleetKey) ?? syncService.cloudLaneReplacementInstance(fleetKey: fleetKey)
  }
  private var laneName: String { instance?.laneName ?? "this lane" }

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
      .navigationTitle(instance?.isMac == true ? CloudMacWords.name : "\(Brand.cloudName) computer")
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
    // One read when it opens (and per Refresh), then the status again every
    // 12 s while it shows, the app is in front and the computer is on or
    // starting. Closing the sheet, leaving the app or a rest stops it.
    .task(id: liveReadKey) {
      guard scenePhase == .active else { return }
      await read()
      guard instance?.isResting == false else { return }
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(Self.liveRefreshSeconds)) } catch { return }
        guard !Task.isCancelled, scenePhase == .active, instance?.isResting == false else { return }
        await readStatus()
      }
    }
    .fullScreenCover(isPresented: $macScreenOpen) {
      if let instance {
        CloudMacScreenSheet(instanceId: instance.id, name: laneName)
      }
    }
    .confirmationDialog("Clear caches on \(laneName)?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Clear caches") { clearCaches() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("\(Brand.name) deletes package and build caches. Repositories, dependencies, images and emulators stay. It measures its disk again when it's next idle.")
    }
    .confirmationDialog(
      instance?.isMac == true ? "Delete the Mac of \(laneName) and its drive?" : "Free the computer of \(laneName)?",
      isPresented: $confirmFree,
      titleVisibility: .visible
    ) {
      Button(instance?.isMac == true ? "Delete the Mac" : "Free the computer") { freeComputer() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(instance?.isMac == true
        ? "\(Brand.name) pushes the lane's work to its branch on GitHub, then deletes the Mac and its drive. The lane, its chats and the work it pushed stay. Your next message starts a new Mac."
        : "\(Brand.name) pushes its work to GitHub, then removes the computer. The lane and its chats stay. Your next message makes a new computer.")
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
      presenting: heldDeleteAsk?.words
    ) { words in
      Button(CloudIdleHeldWords.confirmLabel, role: .destructive) {
        if let ask = heldDeleteAsk { deleteHeld(instanceId: ask.instanceId, words: words) }
      }
      Button("Cancel", role: .cancel) {}
    } message: { words in
      Text(words.confirmBody)
    }
    .sheet(isPresented: $cloudPageOpen) {
      CloudPaneSheet(syncService: syncService)
    }
    // Change size and Delete lane open over this sheet; their toasts show here.
    .cloudLaneActionsHost()
  }

  // MARK: Reads

  /// Once per open (and per Try again): the account's list if stale, the
  /// status read (for awake/waking computers only) and the account's moves.
  /// None of them wakes the computer.
  /// The poll's key: a new computer, a Refresh, the app in front or not, a rest.
  private var liveReadKey: String {
    "\(instance?.id ?? "")#\(liveAttempt)#\(scenePhase == .active)#\(instance?.isResting == true)"
  }

  /// The status alone, for the 12 s refresh: a failure keeps the last answer on screen.
  private func readStatus() async {
    guard let current = instance, !current.isResting, let calls = await statusReader.calls(syncService) else { return }
    do {
      let next = try await calls.status(current.id)
      guard !Task.isCancelled else { return }
      if next != live { live = next }
      liveRead = .read
    } catch {
      if Task.isCancelled { return }
      CrashReporting.breadcrumb("cloud.lane_status", message: "status_refresh_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
    }
  }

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
      move = try await calls.moves().first { $0.involves(instanceId) && !$0.isFinished }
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

  @ViewBuilder
  private func content(now: Date) -> some View {
    let instance = instance
    let state = cloudLaneState(fleetKey: fleetKey, sync: syncService, store: store)
    let computer = CloudLaneComputerWords(instance)
    let power = cloudLanePower(state: state, computer: computer, stopAsked: sleeps.isAsked(instance?.id))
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
          job: cloudLaneMoveLine(move, laneName: laneName, tiers: cloudPhoneTiers(store.account?.catalog)),
          setup: setupLine(instance),
          timeText: { Date(timeIntervalSince1970: $0 / 1000).formatted(date: .omitted, time: .shortened) },
          inChat: !inTerminal
        )
        machineCard(model, power: power, instance: instance, macPhase: computer.macPhase)
        actions(model, power: power, instance: instance)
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
  /// the two thumb buttons, the meters and the run's summary. Dragged up:
  /// the alerts, the disk, the inspector and the rest.
  @ViewBuilder
  private func machineCard(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> some View {
    let meters = power == .awake ? cloudTelemetryMeters(live: live, instance: instance, isMac: model.isMac) : []
    CloudMachineHeroCard(
      hero: hero(model, power: power),
      // Beside a price only: ads change what it costs while it is on.
      manageAds: model.price != nil && CloudAdPriceWords(store.account) != nil ? { cloudPageOpen = true } : nil
    )
    .adeInspectable("CloudLane.Status")
    thumbRow(model, power: power, instance: instance, macPhase: macPhase)
    if model.resting, !model.restingLines.isEmpty {
      restingLinesView(model.restingLines, drive: model.isMac ? vaultedDriveLine(instance) : nil)
        .adeKitCard()
    }
    if model.isMac, power == .waking || power == .stopping, let step = cloudMacLifecycleStep(power == .stopping ? .stopping : macPhase) {
      CloudMacLifecycleRail(current: step)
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
    summaryCard(model)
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
    ignoredFilesCard(instance)
    inspector(model, power: power, instance: instance, macPhase: macPhase)
  }

  /// The hero's words from the model: what it is, its state, the run, the price.
  private func hero(_ model: CloudLaneStatusModel, power: CloudLanePower) -> CloudMachineHero {
    CloudMachineHero(
      kind: model.isMac ? .mac : .linux,
      tierId: model.tierId,
      title: model.identity,
      subtitle: laneName,
      stateText: model.stateText,
      stateTone: model.setup != nil ? .warn : power.tone,
      run: model.run,
      agentsLit: model.agentsLit,
      rate: model.price?.text,
      rateOther: model.price?.other,
      rateReduced: model.price?.reduced == true,
      rateWhy: model.price?.why
    )
  }

  /// A stopped Mac's drive: "Drive vaulted · 7.5 of 20 GB saved".
  private func vaultedDriveLine(_ instance: CloudServerInstance) -> CloudLaneStatusLine? {
    guard let drive = instance.mac?.drive, drive.sizeGb > 0 else { return nil }
    let used = drive.usedGb.map { "\(cloudGbText($0)) of " } ?? ""
    return CloudLaneStatusLine(key: "vaulted", text: "Drive vaulted · \(used)\(cloudGbText(drive.sizeGb)) GB saved")
  }

  /// Two big buttons under the hero. Linux: Sleep or Wake, and Resize. A Mac:
  /// View screen, and Stop or Start.
  @ViewBuilder
  private func thumbRow(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> some View {
    let power = powerAction(model, power: power, instance: instance, macPhase: macPhase)
    let resize = !instance.isMac && instance.allows("resize") && !model.changing
    let screen = instance.isMac && power != nil && self.isAwake(instance)
    if power != nil || resize || screen {
      let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
      layout {
        if screen {
          CloudThumbButton(title: "View screen", symbol: "display", prominent: true) {
            ADEHaptics.light()
            macScreenOpen = true
          }
        }
        if let power {
          CloudThumbButton(title: power.title, symbol: power.symbol, busy: power.busy, action: power.run)
        }
        if resize {
          CloudThumbButton(title: "Resize", symbol: "arrow.up.left.and.arrow.down.right") {
            ADEHaptics.light()
            CloudLaneActions.shared.manageComputer(instanceId: instance.id)
          }
          .accessibilityHint("Opens this computer's page with its sizes.")
        }
      }
    }
  }

  private func isAwake(_ instance: CloudServerInstance) -> Bool {
    !instance.isResting && !instance.isStopping
  }

  /// The run in a few labelled lines: its cost, how long the credits last,
  /// the credits left, when it stops, its work on GitHub.
  @ViewBuilder
  private func summaryCard(_ model: CloudLaneStatusModel) -> some View {
    let work = (model.details + model.alerts).first { $0.key == "work" && $0.tone == .ok }
    if !model.facts.isEmpty || work != nil {
      VStack(alignment: .leading, spacing: 10) {
        ForEach(model.facts) { fact in
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(fact.label).font(.footnote).foregroundStyle(ADEColor.textMuted).fixedSize()
              Spacer(minLength: 8)
              factValue(fact).multilineTextAlignment(.trailing)
            }
            VStack(alignment: .leading, spacing: 1) {
              Text(fact.label).font(.caption).foregroundStyle(ADEColor.textMuted)
              factValue(fact)
            }
          }
          .accessibilityElement(children: .combine)
        }
        if let work { lineView(work) }
      }
      .adeKitCard()
    }
  }

  private func factValue(_ fact: CloudLaneStatusFact) -> some View {
    Text(fact.text)
      .font(.subheadline.weight(fact.key == "cost" ? .semibold : .regular))
      .monospacedDigit()
      .foregroundStyle(toneColor(fact.tone) ?? (fact.key == "cost" ? CloudBrandColor.lampText : ADEColor.textPrimary))
      .fixedSize(horizontal: false, vertical: true)
  }

  /// What uses the disk, as the computer last measured it: one bar in parts,
  /// each part's size, and Clear caches while it is awake (it never wakes it).
  @ViewBuilder
  private func diskCard(_ instance: CloudServerInstance, power: CloudLanePower) -> some View {
    if let usage = instance.diskUsage, !usage.items.isEmpty {
      let limit = instance.resources?.disk ?? usage.totalGb
      let parts = usage.items.sorted { $0.gb > $1.gb }
      let clearable = usage.items.filter { $0.clearable == true }.reduce(0) { $0 + $1.gb }
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .firstTextBaseline) {
          Text("Disk breakdown").font(.subheadline.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          Text("Measured \(cloudAgo(usage.measuredAt, now: Date()))")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
        CloudSegmentBar(segments: cloudDiskShares(usage, limitGb: limit), height: 8)
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(parts.prefix(6).enumerated()), id: \.offset) { _, part in
            HStack(spacing: 8) {
              Text(part.label).font(.footnote).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
              if part.clearable == true { ADEKitTag(text: "Safe to clear", tone: .ok) }
              Spacer(minLength: 6)
              Text(cloudGb(part.gb)).font(.adeMono(12)).foregroundStyle(ADEColor.textSecondary)
            }
            .accessibilityElement(children: .combine)
          }
        }
        Text("\(cloudGb(usage.totalGb)) used of \(cloudGb(limit))")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
        if clearable > 0, power == .awake {
          Button { confirmClear = true } label: {
            Label(clearing ? "Clearing caches…" : "Clear \(cloudGb(clearable)) of caches", systemImage: "sparkles")
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(clearing)
        }
      }
      .adeKitCard()
    }
  }

  /// The files git ignores on it (`.env` and the like): a delete loses them.
  @ViewBuilder
  private func ignoredFilesCard(_ instance: CloudServerInstance) -> some View {
    if let ignored = instance.ignoredFiles, !ignored.paths.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text("Files git ignores").font(.subheadline.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
        Text("They aren't on GitHub, so deleting the computer loses them.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        ForEach(Array(ignored.paths.prefix(6).enumerated()), id: \.offset) { _, path in
          Text(path).font(.adeMono(12)).foregroundStyle(ADEColor.textPrimary).lineLimit(1).truncationMode(.middle)
        }
        if ignored.more > 0 || ignored.paths.count > 6 {
          let more = ignored.more + max(0, ignored.paths.count - 6)
          Text("And \(more) more").font(.caption).foregroundStyle(ADEColor.textMuted)
        }
      }
      .adeKitCard()
    }
  }

  /// "Machine inspector": the facts behind the card, the ids to copy, and two
  /// power moves (copy diagnostics, free the computer and keep the lane).
  @ViewBuilder
  private func inspector(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> some View {
    let facts = inspectorFacts(model, instance: instance)
    let details = model.details.filter { $0.key != "work" || $0.tone != .ok }
    VStack(alignment: .leading, spacing: 0) {
      Button {
        if reduceMotion { inspectorOpen.toggle() } else { withAnimation(.snappy(duration: 0.2)) { inspectorOpen.toggle() } }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: "list.bullet.rectangle")
            .font(.body.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 24)
            .accessibilityHidden(true)
          Text("Machine inspector").font(.body).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          Image(systemName: "chevron.right")
            .font(.caption.weight(.bold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(inspectorOpen ? 90 : 0))
            .accessibilityHidden(true)
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityValue(inspectorOpen ? "Open" : "Closed")
      if inspectorOpen {
        VStack(alignment: .leading, spacing: 12) {
          if !details.isEmpty {
            VStack(alignment: .leading, spacing: 8) { ForEach(details) { lineView($0) } }
          }
          CloudInspectorGrid(facts: facts) { fact in
            CloudLaneActions.shared.toast = ADEToastMessage(text: "\(fact.label) copied", kind: .success)
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.bottom, 12)
        .transition(.opacity)
        ADESettingsHairline()
        actionRow("Copy diagnostics", symbol: "doc.on.clipboard", hint: "Copies a short summary of this computer to share with support.") {
          copyDiagnostics(model, instance: instance, facts: facts)
        }
        if instance.laneId != nil, macPhase != .driveLost, !model.changing {
          ADESettingsHairline()
          actionRow(
            freeing ? "Freeing…" : (model.isMac ? "Delete the Mac (keep lane)" : "Free computer (keep lane)"),
            symbol: "shippingbox",
            hint: "Pushes the lane's work to GitHub, then removes the computer. The lane and its chats stay.",
            disabled: freeing
          ) { confirmFree = true }
        }
      }
    }
    .adeKitCard(padding: nil)
  }

  private func inspectorFacts(_ model: CloudLaneStatusModel, instance: CloudServerInstance) -> [CloudInspectorFact] {
    var facts: [CloudInspectorFact] = []
    let verdicts = live?.verdicts
    if let word = cloudVerdictWord(verdicts?.overall) { facts.append(.init(key: "overall", label: "Overall", value: word, tone: cloudVerdictTone(verdicts?.overall))) }
    if let word = cloudVerdictWord(verdicts?.cpu) { facts.append(.init(key: "cpu", label: "CPU", value: word, tone: cloudVerdictTone(verdicts?.cpu))) }
    if let word = cloudVerdictWord(verdicts?.memory ?? live?.memory) { facts.append(.init(key: "memory", label: "Memory", value: word, tone: cloudVerdictTone(verdicts?.memory ?? live?.memory))) }
    if let word = cloudVerdictWord(verdicts?.disk) { facts.append(.init(key: "disk", label: "Disk", value: word, tone: cloudVerdictTone(verdicts?.disk))) }
    if let restarts = live?.restarts { facts.append(.init(key: "restarts", label: "Restarts", value: restarts == 0 ? "None this run" : "\(restarts) this run", tone: restarts > 0 ? .warn : .neutral)) }
    if let version = instance.templateVersion {
      let behind = instance.targetTemplate.map { $0 != version ? " · \($0) is out" : " · up to date" } ?? ""
      facts.append(.init(key: "image", label: "Image", value: "\(version)\(behind)"))
    }
    if let created = instance.created { facts.append(.init(key: "created", label: "Created", value: Date(timeIntervalSince1970: created).formatted(date: .abbreviated, time: .shortened))) }
    if let active = instance.lastActiveAt { facts.append(.init(key: "active", label: "Last active", value: cloudAgo(active, now: Date()))) }
    facts.append(.init(key: "instance", label: "Instance ID", value: instance.id, copyable: true))
    if let key = instance.machineKey { facts.append(.init(key: "machine", label: "Machine key", value: key, copyable: true)) }
    return facts
  }

  private func copyDiagnostics(_ model: CloudLaneStatusModel, instance: CloudServerInstance, facts: [CloudInspectorFact]) {
    var lines = ["\(Brand.cloudName) computer: \(model.identity)", "State: \(model.stateText)", "Lane: \(laneName)"]
    if let run = model.run { lines.append("Run: \(run)") }
    for meter in cloudTelemetryMeters(live: live, instance: instance, isMac: model.isMac) {
      lines.append("\(meter.label): \(meter.value)\(meter.detail.map { " \($0)" } ?? "")")
    }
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
    /// When asleep, sending a message is the primary way to wake: manual Wake
    /// is shown as a softer secondary/tinted button underneath the explanation.
    var secondary = false
    let run: () -> Void
  }

  private func powerAction(_ model: CloudLaneStatusModel, power: CloudLanePower, instance: CloudServerInstance, macPhase: CloudMacPhase?) -> PowerAction? {
    let mac = instance.isMac
    // A Mac starts again with its drive; a lost drive can't, and one the server can't start now offers no start.
    let startable = mac
      ? (power == .asleep || (macPhase == .startFailed && power == .trouble)) && instance.unavailable == nil
      : power == .asleep
    if startable {
      let title = mac ? (macPhase == .startFailed ? "Couldn't start · Try again" : "Start the Mac") : "Wake now"
      return PowerAction(title: title, symbol: mac ? "play.circle" : "sun.max", secondary: power == .asleep) { wake() }
    }
    if power == .waking {
      return PowerAction(title: "\(power.text(macPhase: macPhase, updating: instance.isUpdating))…", symbol: "sun.horizon", busy: true) {}
    }
    // A Mac also stops on its own a few minutes after work ends; "Stop now" saves its drive at once.
    if power == .awake, !model.changing {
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
        let days = idle.map { cloudDeletingSoonDays(deletesAt: $0.deletesAt) } ?? 1
        rows.append(AnyView(actionRow(keeping ? "Keeping…" : "Keep this computer", symbol: "clock.arrow.circlepath", hint: "Otherwise it is deleted in \(days) \(days == 1 ? "day" : "days") because it isn't used.", disabled: keeping || deletingHeld) { keep(instance) }))
      }
      // Kept after a failed save: desktop's "Delete anyway" (an account call, no wake).
      if let idle, let held = CloudIdleHeldWords(idle, now: Date().timeIntervalSince1970 * 1000) {
        rows.append(AnyView(actionRow(deletingHeld ? "Deleting…" : "Delete anyway", symbol: "trash", tone: .crit, hint: held.title, disabled: keeping || deletingHeld) {
          heldDeleteAsk = (instance.id, held)
        }))
      }
      if !instance.isMac, instance.allows("disk_grow"), !model.changing {
        rows.append(AnyView(actionRow("Grow disk", symbol: "arrow.up.right.square", hint: "Opens this computer's page, where its disk grows.") {
          CloudLaneActions.shared.manageComputer(instanceId: instance.id)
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
      if let laneId = instance.laneId {
        actionRow("Delete lane", symbol: "trash", tone: .crit) {
          CloudLaneActions.shared.delete(CloudLaneDeleteTarget(
            instanceId: instance.id,
            accountMachineKey: instance.machineKey,
            laneId: laneId,
            laneName: laneName,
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
  /// (it also connects the chat). A failure shows as the wake-failed line.
  private func wake() {
    ADEHaptics.light()
    let sync = syncService
    let key = fleetKey
    dismiss()
    wakeCloudLaneComputer(fleetKey: key, sync: sync)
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
      sleepAsk = PendingSleep(question: question, instanceId: instance.id, name: laneName, mac: mac)
    } else {
      sleepNow(instanceId: instance.id, name: laneName, mac: mac)
    }
  }

  /// The sheet closes; the mark reads going to sleep from now, and the toast says how it went.
  private func sleepNow(instanceId: String, name: String, mac: Bool) {
    ADEHaptics.light()
    let sync = syncService
    dismiss()
    Task { @MainActor in
      await CloudLaneSleepRequests.shared.sleep(instanceId: instanceId, name: name, mac: mac, using: sync)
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

  /// Clear caches on an awake computer (the button shows only then, so it
  /// never wakes one); the toast says what it freed.
  private func clearCaches() {
    guard !clearing, let instance else { return }
    clearing = true
    let instanceId = instance.id
    let name = laneName
    let sync = syncService
    Task { @MainActor in
      defer { clearing = false }
      guard let client = await sync.cloudServerClient() else {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't clear caches on \(name)", kind: .failure, detail: "Sign in to \(Brand.name), then try again.")
        return
      }
      let outcome = await client.clearCaches(instanceId: instanceId)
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
    guard !freeing, let instance else { return }
    freeing = true
    let instanceId = instance.id
    let mac = instance.isMac
    let name = laneName
    let sync = syncService
    Task { @MainActor in
      defer { freeing = false }
      guard let client = await sync.cloudServerClient() else {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't free \(name)'s computer", kind: .failure, detail: "Sign in to \(Brand.name), then try again.")
        return
      }
      let outcome = await client.freeLane(instanceId: instanceId)
      if outcome.ok {
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: mac ? "Deleted \(name)'s Mac" : "Freed \(name)'s computer",
          kind: .success,
          detail: mac ? "The lane and its chats stay. Your next message starts a new Mac." : "The lane and its chats stay. Your next message makes a new computer."
        )
        dismiss()
      } else {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: mac ? "Kept \(name)'s Mac" : "Kept \(name)'s computer", kind: .failure, detail: cloudPhoneWords(outcome.message))
      }
      await sync.refreshCloudServerInstances()
    }
  }

  /// "Keep this computer": the server restarts its idle clock, with no wake.
  private func keep(_ instance: CloudServerInstance) {
    guard !keeping else { return }
    keeping = true
    let instanceId = instance.id
    let name = laneName
    Task { @MainActor in
      let failure = await store.keep(instanceId: instanceId, using: syncService)
      keeping = false
      if let failure {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't keep \(name)'s computer", kind: .failure, detail: failure)
      } else {
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Kept \(name)'s computer", kind: .success, detail: "It stays. Its unused days start over.")
      }
    }
  }
}

// MARK: - The sheet's rows and state cards

/// A state the sheet can't show the computer's card for: a failed wake, a
/// refusal, a deleted computer, or no answer from DAEX Cloud.
enum CloudLaneStateCardKind: Equatable {
  case wakeFailed(String)
  case refused(String)
  case deleted
  case offline
}

/// That state's card in `CloudLaneStatusSheet`: its line, a hairline and one
/// action. Internal so the DEBUG preview draws the same card.
struct CloudLaneStateCard: View {
  let kind: CloudLaneStateCardKind
  let action: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      CloudLaneStatusLineRow(line: line)
        .padding(ADEKit.inset)
      ADESettingsHairline()
      CloudLaneActionRow(title: actionTitle, symbol: actionSymbol, action: action)
    }
    .adeKitCard(padding: nil)
  }

  private var line: CloudLaneStatusLine {
    switch kind {
    case .wakeFailed(let message):
      return CloudLaneStatusLine(key: "wake-failed", text: message, tone: .warn)
    case .refused(let message):
      return CloudLaneStatusLine(key: "refused", text: message, tone: .warn)
    case .deleted:
      return CloudLaneStatusLine(
        key: "deleted",
        text: "Computer was deleted",
        detail: "Your lane and chats stay here. Send a message in this chat to start a new \(Brand.cloudName) computer."
      )
    case .offline:
      return CloudLaneStatusLine(
        key: "offline",
        text: "Couldn't reach \(Brand.cloudName)",
        tone: .warn,
        detail: "Check your connection and try again."
      )
    }
  }

  private var actionTitle: String {
    switch kind {
    case .wakeFailed, .offline: return "Try again"
    case .refused, .deleted: return "\(Brand.cloudName) page"
    }
  }

  private var actionSymbol: String {
    switch kind {
    case .wakeFailed, .offline: return "arrow.clockwise"
    case .refused, .deleted: return "arrow.up.forward.app"
    }
  }
}

/// One status line: its mark, its sentence and its quieter detail.
struct CloudLaneStatusLineRow: View {
  let line: CloudLaneStatusLine

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: Self.symbol(line))
        .font(.caption.weight(.semibold))
        .foregroundStyle(Self.toneColor(line.tone) ?? ADEColor.textMuted)
        .frame(width: 16)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(line.text)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        if let detail = line.detail {
          Text(detail)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// A line's mark: trouble first, then the lane's move or setup, its work on GitHub, the disk, credits.
  static func symbol(_ line: CloudLaneStatusLine) -> String {
    if line.tone == .warn || line.tone == .crit { return "exclamationmark.triangle.fill" }
    switch line.key {
    case "job", "setup": return "icloud"
    case "work": return "checkmark.circle.fill"
    case "disk": return "internaldrive"
    case "credits": return "circle.hexagongrid"
    default: return "waveform.path.ecg"
    }
  }

  static func toneColor(_ tone: CloudLaneStatusLine.Tone?) -> Color? {
    switch tone {
    case .ok?: return ADEColor.success
    case .warn?: return ADEColor.warning
    case .crit?: return ADEColor.danger
    case nil: return nil
    }
  }
}

/// One of the sheet's action rows: a mark, a title, the row's tap.
struct CloudLaneActionRow: View {
  let title: String
  let symbol: String
  var tone: ADEKitTone = .neutral
  var hint: String? = nil
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol)
          .font(.body.weight(.medium))
          .foregroundStyle(tone == .neutral ? ADEColor.textSecondary : tone.color)
          .frame(width: 24)
          .accessibilityHidden(true)
        Text(title)
          .font(.body)
          .foregroundStyle(tone == .crit ? ADEColor.danger : ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(disabled)
    .accessibilityHint(hint ?? "")
  }
}

// MARK: - A Cloud Mac's screen

/// "View screen": a running Cloud Mac's screen through NoMac's own viewer
/// (`CloudMacScreenModel`, an account call by the computer's id that wakes
/// nothing). Watch only until Take over; the link ends when this closes or
/// the app leaves the front.
struct CloudMacScreenSheet: View {
  let instanceId: String
  let name: String
  @StateObject private var model = CloudMacScreenModel()
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    NavigationStack {
      ZStack {
        Color.black.ignoresSafeArea()
        stage.padding(12)
      }
      .navigationTitle("Mac screen")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if model.phase == .ready, model.link != nil {
          ToolbarItem(placement: .topBarLeading) {
            Button(model.controls ? "Watch only" : "Take over") {
              ADEHaptics.light()
              model.setControl(!model.controls)
            }
            .disabled(!model.controls && !model.canTakeOver)
          }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close")
        }
      }
      .toolbarBackground(.visible, for: .navigationBar)
      .environment(\.colorScheme, .dark)
    }
    .onAppear {
      let sync = syncPublishes.service
      model.show(instanceId: instanceId, client: { await sync.cloudServerClient() })
    }
    .onDisappear { model.stop() }
    .onChange(of: scenePhase) { _, phase in model.setAway(phase == .background) }
  }

  @ViewBuilder
  private var stage: some View {
    switch model.phase {
    case .ready:
      if let link = model.link, let url = URL(string: link.url), cloudMacViewURLAllowed(url) {
        NoMacViewerWebView(
          url: url,
          interactive: model.controls,
          allowsNavigation: cloudIsNoMacPage,
          onLoadError: { model.pageFailed($0) },
          onProcessEnded: { model.pageDied() },
          onStatus: { model.pageSaid($0) }
        )
        .aspectRatio(16.0 / 10.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(alignment: .bottom) {
          if let notice = model.notice {
            Text(notice)
              .font(.footnote)
              .foregroundStyle(.white)
              .padding(10)
              .background(Color.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
              .padding(10)
          }
        }
        .accessibilityLabel(model.controls ? "Mac screen, you control it" : "Mac screen, watch only")
      } else {
        ProgressView().tint(.white)
      }
    case .error(let message):
      VStack(spacing: 12) {
        Text(message)
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.85))
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Button("Try again") {
          ADEHaptics.light()
          model.retry()
        }
        .buttonStyle(ADEKitButtonStyle())
      }
      .padding(24)
    case .fallback:
      Text("\(Brand.cloudName) can't show this Mac's screen here yet. Open it from the lane's tools in a chat.")
        .font(.footnote)
        .foregroundStyle(.white.opacity(0.85))
        .multilineTextAlignment(.center)
        .padding(24)
    case .loading, .off:
      ProgressView().tint(.white)
    }
  }
}
