import SwiftUI
import UIKit

// DAEX Cloud inside the normal Work flow: the lines a cloud lane's chat
// shows about its computer (asleep, waking, deleted, refused, deleting soon).
// The sign-in step is in `CloudSignInSteps.swift`, the header button and its
// sheet in `CloudLaneStatusSheet.swift`, held messages in
// `CloudQueuedMessages.swift`, and a launch's row, page and setup card in
// `WorkCloudLaunchViews.swift`. A cloud chat's empty state, composer line and
// error banner are the `WorkChatSessionView` extension at the end. Nothing
// here wakes a computer by being shown.

// MARK: - A cloud lane's computer, as its chats and lane detail show it

/// What a cloud lane's chat or lane detail says about the lane's computer.
/// Read from state only: showing it never wakes anything.
enum CloudLaneState: Hashable {
  /// Up and connected: nothing to say.
  case awake
  /// Resting. The screen shows the saved copy; a send wakes the computer.
  case asleep
  /// A wake is on its way (from this phone, another device, or a timed wake).
  case waking
  /// The computer was deleted; the next send continues on a new computer.
  case deleted
  /// A wake of this computer failed: the server's sentence. The person can close it.
  case wakeFailed(String)
  /// ADE Cloud refuses work for the account now (blocked, out of hours): the
  /// server's sentence. It stays while the account state holds.
  case refused(String)
  /// The computer lost its DAEX sign-in, awake or not: nothing reaches it
  /// until it signs in again. `signingIn`: that runs now, from this phone.
  case signedOut(signingIn: Bool)
}

/// The live computer that took over a deleted computer's lane: a computer
/// made for one of the lanes whose saved chats still list under the deleted
/// computer's key (it moves them once it joins the account).
func cloudLaneReplacementInstance(savedAccountKey: String, chats: [CloudSavedChatRow], instances: [CloudServerInstance]) -> CloudServerInstance? {
  let key = savedAccountKey.lowercased()
  let laneIds = Set(chats.filter { $0.machineKey.lowercased() == key }.compactMap { nonEmptyTrimmed($0.laneId) })
  guard !laneIds.isEmpty else { return nil }
  return instances.first { box in
    guard let laneId = box.laneId, !box.isGone else { return false }
    return laneIds.contains(laneId) && box.machineKey?.lowercased() != key
  }
}

/// Where a deleted computer's chat went: the computer that took its lane
/// joined the account and lists the chat now. Its device id (from the
/// account's machine list, lower-cased key → device id) and that copy's
/// project; nil while it still lists under the deleted computer.
func cloudMovedSavedChat(
  chatId: String,
  savedAccountKey: String,
  chats: [CloudSavedChatRow],
  deviceIdByMachineKey: [String: String]
) -> (deviceId: String, projectId: String, projectRoot: String?)? {
  let key = savedAccountKey.lowercased()
  guard !chats.contains(where: { $0.chatId == chatId && $0.machineKey.lowercased() == key }) else { return nil }
  for row in chats where row.chatId == chatId {
    guard let deviceId = deviceIdByMachineKey[row.machineKey.lowercased()],
          let projectId = nonEmptyTrimmed(row.projectId) else { continue }
    return (deviceId, projectId, nonEmptyTrimmed(row.projectRoot))
  }
  return nil
}

/// A follow can stop reading the computer list: the computer that takes the
/// chat is on and joined the account, or its start ended without it (deleted, unavailable, a lost
/// drive, or at rest again after it was seen coming up). No computer yet
/// (the queue hasn't made it): not settled.
func cloudFollowSettled(_ box: CloudServerInstance?, sawComingUp: Bool) -> Bool {
  guard let box else { return false }
  // A new computer reads running before it joins the account; the chat moves to it at the join.
  if box.isAwake { return box.machineKey != nil }
  if box.isGone || box.unavailable != nil || box.macDriveLost { return true }
  return sawComingUp && box.isResting
}

/// The machine keys of live computers the account's machine list doesn't
/// name yet: they joined after it was read.
func cloudJoinedMachineKeys(_ instances: [CloudServerInstance], accountMachineKeys: [String]) -> Set<String> {
  let known = Set(accountMachineKeys.map { $0.lowercased() })
  return Set(instances.filter { !$0.isGone }.compactMap { $0.machineKey?.lowercased() }).subtracting(known)
}

@MainActor
func cloudLaneState(fleetKey: String?, sync: SyncService, store: AccountCloudStore) -> CloudLaneState? {
  guard let fleetKey, sync.isCloudFleetKey(fleetKey) else { return nil }
  if sync.machineFleet?.isLive(fleetKey) == true || (fleetKey == sync.workspaceMachineKey && sync.presentedLink.showsLive) {
    return .awake
  }
  if let box = sync.cloudServerInstance(fleetKey: fleetKey), box.signedOut, box.unavailable == nil {
    return .signedOut(signingIn: CloudComputerActions.shared.isSigningIn(box.id))
  }
  if let failure = sync.cloudWakeFailure(fleetKey: fleetKey) { return .wakeFailed(failure) }
  if sync.wakingCloudMachineKeys.contains(fleetKey) { return .waking }
  let instance = sync.cloudServerInstance(fleetKey: fleetKey)
  if fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix), instance == nil || instance?.isGone == true {
    // A message already made the lane's new computer: it is coming up (it
    // joins the account, then the chat moves to it), not deleted.
    return sync.cloudLaneReplacementInstance(fleetKey: fleetKey) == nil ? .deleted : .waking
  }
  if instance?.isComingUp == true { return .waking }
  // Explicit account access blocks (read-only/disabled) always take precedence,
  // while event-wake eligibility runs before the generic size-based credit refusal
  // so a zero-rate Small keeps waking when Pricing v3 (`account.pricing`) is off.
  let accessBlocked = store.access.map { $0.readOnly || !$0.enabled } ?? false
  if !accessBlocked,
     sync.scoutTextWakeMatches(fleetKey: fleetKey),
     instance?.isGone != true,
     instance?.status != "deleting",
     instance?.status != "failed",
     instance?.unavailable == nil,
     instance?.macDriveLost != true,
     store.account.map({ !cloudEventWakeOutOfCredits($0, instance: instance) }) ?? true {
    return .waking
  }
  // A wake of a Small still runs at 0 credits under Pricing v3; a bigger size or a Mac does not.
  if let refusal = store.startRefusal(cloudStartSize(of: instance, account: store.account)) { return .refused(refusal) }
  // Up with no link from this phone (a send through the account woke it): not asleep.
  if instance?.isAwake == true { return .awake }
  return .asleep
}

/// Wakes a cloud lane's computer through the chat's own path (and connects the
/// chat). Any failure surfaces as the lane's wake-failed state. A computer
/// that lost its DAEX sign-in never answers a wake: it signs in again first.
@MainActor
func wakeCloudLaneComputer(fleetKey: String, sync: SyncService) {
  sync.clearCloudWakeFailure(fleetKey: fleetKey)
  Task { @MainActor in
    if let box = sync.cloudServerInstance(fleetKey: fleetKey), box.signedOut {
      guard await signInCloudComputerAgain(box, sync: sync) else { return }
    }
    _ = await sync.wakeCloudComputer(fleetKey: fleetKey, reason: .userButton, timeout: .seconds(150))
  }
}

/// Why a send to this cloud lane's chat cannot go through right now; nil when
/// sending is allowed (including asleep chats, where a send wakes the computer).
@MainActor
func cloudSendBlockedReason(fleetKey: String?, sync: SyncService, store: AccountCloudStore) -> String? {
  guard let fleetKey, sync.isCloudFleetKey(fleetKey) else { return nil }
  switch cloudLaneState(fleetKey: fleetKey, sync: sync, store: store) {
  case .refused(let reason)?:
    return reason
  case .deleted?:
    return cloudDeletedComputerFacts(fleetKey: fleetKey, sync: sync, store: store)?.blocked
  case .asleep?:
    guard let instance = sync.cloudServerInstance(fleetKey: fleetKey) else { return nil }
    if let unavailable = instance.unavailable { return unavailable }
    if instance.macDriveLost {
      return CloudMacWords.sentence(instance.mac) ?? CloudMacWords.stateSentence("drive_lost") ?? "This Mac's drive was lost."
    }
    return nil
  case .signedOut?:
    return "This chat's computer is signed out of \(Brand.name). Your draft is safe."
  case .awake?, .waking?, .wakeFailed?, nil:
    return nil
  }
}

/// Plain-language progress shown under a held cloud message while the server
/// wakes/starts the lane's computer and hands the message to the agent.
func cloudHeldWorkingPresentation(
  messages: [CloudChatQueuedMessage],
  state: CloudLaneState?,
  computer: CloudLaneComputerWords,
  providerLabel: String?,
  isLive: Bool,
  isStartingReplacement: Bool = false
) -> (label: String, detail: String?) {
  let active = messages.filter { $0.isMoving || $0.state == "delivered" }
  if active.contains(where: { $0.state == "sending" || $0.state == "delivered" }) || isLive {
    if let providerLabel = nonEmptyTrimmed(providerLabel) {
      return ("Starting \(providerLabel)…", nil)
    }
    return ("Sending to the agent…", nil)
  }
  if case .signedOut(let signingIn)? = state {
    return (signingIn ? "Signing in…" : "Waiting for a sign-in…", "Sent once the computer is signed in.")
  }
  if computer.macPhase == .queued {
    return ("Waiting for a free Mac…", "Starts as soon as one is free.")
  }
  if computer.macPhase != nil {
    // Not queued (above): "Starting a new Mac…" or "Starting the Mac…".
    return (computer.wakingTitle(isStartingReplacement: isStartingReplacement), "Ready \(CloudMacWords.startWords).")
  }
  if isStartingReplacement || state == .deleted {
    return ("Starting a new \(Brand.cloudName) computer…", "Usually takes about a minute.")
  }
  if computer.stopping {
    return ("Waiting for the computer…", "It will wake once it finishes going to sleep.")
  }
  return ("Waking \(Brand.cloudName) computer…", "Usually takes about a minute.")
}

/// A cloud lane computer's Mac phase and the sentence the server can't-wake
/// state carries, from its account-server row. Read only; never wakes it.
struct CloudLaneComputerWords: Hashable {
  /// Where the Mac is; nil on Linux.
  var macPhase: CloudMacPhase? = nil
  /// The server's sentence for the Mac's state, or why its start failed.
  var macSentence: String? = nil
  /// The server can't wake or send to it now (`computer_unavailable`).
  var unavailable: String? = nil
  /// A Linux computer going to sleep (`stopping`): no wake until it rests.
  var stopping = false
  /// A Linux computer updating its image (including on wake).
  var updating = false

  init(macPhase: CloudMacPhase? = nil, macSentence: String? = nil, unavailable: String? = nil, stopping: Bool = false, updating: Bool = false) {
    self.macPhase = macPhase
    self.macSentence = macSentence
    self.unavailable = unavailable
    self.stopping = stopping
    self.updating = updating
  }

  init(_ instance: CloudServerInstance?) {
    guard let instance else { return }
    if instance.isMac {
      macPhase = CloudMacPhase(instance.mac, state: cloudPhoneMachineState(serverStatus: instance.status))
      macSentence = CloudMacWords.sentence(instance.mac)
    } else {
      stopping = instance.isStopping
      updating = instance.isUpdating
    }
    unavailable = instance.unavailable
  }

  /// A waking Mac's title (only for a Mac, `macPhase != nil`): a new Mac for a
  /// deleted computer's lane, else queued for a free Mac, else starting.
  func wakingTitle(isStartingReplacement: Bool) -> String {
    if isStartingReplacement { return "Starting a new Mac…" }
    return macPhase == .queued ? CloudMacPhase.queued.label : "Starting the Mac…"
  }

  /// A waking Mac's detail (only for a Mac): the server's sentence, else the
  /// queued or starting state's sentence.
  var wakingDetail: String {
    macSentence ?? CloudMacWords.stateSentence(macPhase == .queued ? "queued" : "starting") ?? "A Mac can take a few minutes to start."
  }
}

/// How long a wake runs before its line offers Check status (and says it is still starting).
let cloudSlowWakeThreshold: Duration = .seconds(75)

/// The lines at the top of a cloud lane's chat or lane detail: the
/// computer's state, and the idle cleanup's "deleting soon" notice with
/// Keep it. Lives in the pane's top inset, never across the fold.
struct CloudLaneStateLines: View {
  let fleetKey: String?
  /// A chat says what its next message does; a lane page what New computer does.
  var context: CloudLaneLineContext = .chat
  /// False where the header shows asleep and waking instead.
  var showsRestingState = true
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = AccountCloudStore.shared
  @ObservedObject private var computerActions = CloudComputerActions.shared
  @ObservedObject private var botsStore = BotsStore.shared
  @Environment(\.workPageBotId) private var pageBotId
  private var syncService: SyncService { syncPublishes.service }
  @State private var keeping = false
  @State private var keepError: String?
  @State private var deletingHeld = false
  @State private var cloudSheetOpen = false
  @State private var statusSheetOpen = false

  var body: some View {
    let replacementInstance = syncService.cloudLaneReplacementInstance(fleetKey: fleetKey)
    let instance = syncService.cloudServerInstance(fleetKey: fleetKey) ?? replacementInstance
    let scout = pageBotId.flatMap { botsStore.bot($0) }
      ?? botsStore.cloudScout(
        instanceId: instance?.id,
        machineKey: instance?.machineKey ?? fleetKey.flatMap { syncService.cloudAccountMachineKey(fleetKey: $0) }
      )
    let isScout = scout != nil || pageBotId != nil
    let deleting = store.deletingSoon(instanceId: instance?.id)
    let now = Date().timeIntervalSince1970 * 1000
    // Kept after a failed save: its own words, never "deleted in N days … saved first".
    let held = deleting.flatMap { CloudIdleHeldWords($0, now: now) }
    let state = cloudLaneState(fleetKey: fleetKey, sync: syncService, store: store)
    // A chat's next message makes the new computer: its line offers the size,
    // once the account's sizes are known (no menu with nothing in it).
    let deleted = state == .deleted
      ? cloudDeletedComputerFacts(fleetKey: fleetKey, sync: syncService, store: store) ?? .unknown
      : .unknown
    let tiers = cloudPickerSizes(store.allSizes, keeping: deleted.laneSizeId)
    // A kept Mac lane offers the sizes too, so the person can leave the Mac.
    let sizeKey = state == .deleted && context == .chat && !tiers.isEmpty
      ? fleetKey.flatMap { syncService.cloudAccountMachineKey(fleetKey: $0)?.lowercased() }
      : nil
    CloudLaneStateLinesContent(
      state: state,
      showsRestingState: showsRestingState,
      deleting: deleting.flatMap { CloudIdleDeletingWords($0, now: now) },
      held: held,
      deletingSizeLabel: cloudQueueSizeLabel(account: store.account),
      scoutName: scout?.name,
      isScout: isScout,
      deleted: deleted,
      computer: CloudLaneComputerWords(instance),
      context: context,
      sizePick: sizeKey.map { key in
        CloudNewComputerSizePick(
          tiers: tiers,
          picked: store.newComputerSizes[key],
          pick: { store.pickNewComputerSize(machineKey: key, sizeId: $0) },
          laneSizeId: deleted.laneSizeId,
          words: CloudBalanceWords(store.account),
          leftMilli: store.account?.displayHoursLeftMilli
        )
      },
      keeping: keeping || deletingHeld,
      keepError: keepError,
      onDismissFailure: {
        if let fleetKey { syncService.clearCloudWakeFailure(fleetKey: fleetKey) }
      },
      onKeep: {
        guard let instanceId = instance?.id else { return }
        keeping = true
        keepError = nil
        Task {
          keepError = await store.keep(instanceId: instanceId, using: syncService)
          keeping = false
          if keepError == nil { ADEHaptics.success() }
        }
      },
      onDeleteHeld: {
        guard let instanceId = instance?.id, let held else { return }
        deletingHeld = true
        keepError = nil
        Task {
          keepError = await store.deleteHeld(instanceId: instanceId, keepLane: held.hasLane, using: syncService)
          deletingHeld = false
          if keepError == nil { ADEHaptics.success() } else { ADEHaptics.error() }
        }
      },
      isStartingReplacement: replacementInstance != nil,
      onRetryWake: fleetKey.map { key in
        {
          ADEHaptics.light()
          wakeCloudLaneComputer(fleetKey: key, sync: syncService)
        }
      },
      onOpenCloudPage: { cloudSheetOpen = true },
      onCheckStatus: fleetKey != nil ? { ADEHaptics.light(); statusSheetOpen = true } : nil
    )
    .sheet(isPresented: $cloudSheetOpen) {
      CloudPaneSheet(syncService: syncService)
    }
    .sheet(isPresented: $statusSheetOpen) {
      if let fleetKey {
        CloudLaneStatusSheet(subject: .lane(fleetKey: fleetKey), displayName: scout?.name)
      }
    }
  }
}

/// The drawn part of `CloudLaneStateLines`, from plain values.
struct CloudLaneStateLinesContent: View {
  let state: CloudLaneState?
  /// Asleep takes a line; false where the header and composer show it instead.
  /// Active wakes always show here so starting progress is immediately visible.
  var showsRestingState = true
  /// The idle cleanup deletes the computer soon: when, why and what it loses; nil when none is due.
  var deleting: CloudIdleDeletingWords? = nil
  /// The idle cleanup kept the computer because its save failed: the hold's
  /// words, Keep it and Delete anyway (as the desktop chat's hold banner).
  var held: CloudIdleHeldWords? = nil
  /// The size a message after that delete starts the new computer at ("Small").
  var deletingSizeLabel: String? = nil
  /// Scout owning this computer, when it belongs to a scout instead of a lane.
  var scoutName: String? = nil
  var isScout = false
  /// What the `.deleted` line says: what happened and what makes the new
  /// computer, or why ADE can't make one.
  var deleted: CloudDeletedComputerFacts = .unknown
  /// The computer's Mac phase and can't-wake sentence; empty on Linux.
  var computer = CloudLaneComputerWords()
  var context: CloudLaneLineContext = .chat
  /// The `.deleted` chat line's size menu for the new computer; nil shows none.
  var sizePick: CloudNewComputerSizePick? = nil
  var keeping = false
  var keepError: String?
  var onDismissFailure: () -> Void = {}
  var onKeep: () -> Void = {}
  var onDeleteHeld: () -> Void = {}
  var isStartingReplacement = false
  var onRetryWake: (() -> Void)? = nil
  var onOpenCloudPage: (() -> Void)? = nil
  var onCheckStatus: (() -> Void)? = nil
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var whyOpen = false
  @State private var heldWhyOpen = false
  @State private var confirmingDelete = false
  @State private var isSlowMacWake = false

  var body: some View {
    VStack(spacing: 6) {
      switch state {
      case .asleep? where computer.unavailable != nil:
        // The server can't wake or send to it now: its sentence, with no wake.
        line(symbol: "exclamationmark.icloud", title: CloudMacWords.unavailableLabel, detail: computer.unavailable ?? CloudMacWords.unavailableSentence)
      case .asleep? where computer.macPhase == .startFailed || computer.macPhase == .driveLost:
        line(
          symbol: "exclamationmark.triangle",
          title: computer.macPhase?.label ?? "",
          detail: computer.macSentence ?? CloudMacWords.stateSentence("stopped") ?? ""
        )
      case .waking? where showsRestingState && computer.macPhase != nil:
        wakingLine(
          title: computer.wakingTitle(isStartingReplacement: isStartingReplacement),
          detail: computer.wakingDetail,
          showCheckStatus: isSlowMacWake
        )
      case .asleep? where showsRestingState && computer.macPhase == .stopping:
        line(
          symbol: "hourglass",
          title: "Stopping the Mac",
          detail: computer.macSentence ?? CloudMacWords.stateSentence("stopping") ?? ""
        )
      case .asleep? where showsRestingState && computer.macPhase != nil:
        line(
          symbol: "stop.circle",
          title: "Mac stopped",
          detail: "You're reading the saved copy. Sending a message starts the Mac again \(CloudMacWords.startWords)."
        )
      case .asleep? where showsRestingState && computer.stopping:
        // On its way to sleep: no wake yet. A message waits on DAEX Cloud and wakes it after.
        line(
          symbol: "moon",
          title: "Going to sleep",
          detail: "You're reading the saved copy. Sending a message wakes the computer."
        )
      case .waking? where showsRestingState:
        CloudComputerWakeBanner(
          machineName: isStartingReplacement ? "a new \(Brand.cloudName) computer" : "your \(Brand.cloudName) computer",
          titleOverride: isStartingReplacement ? "Starting a new \(Brand.cloudName) computer…" : nil,
          subtitleOverride: context == .lane && !computer.updating ? "The lane opens when it is connected." : nil,
          updating: computer.updating,
          onCheckStatus: onCheckStatus
        )
      case .wakeFailed(let message)?:
        CloudComputerWakeFailedBanner(
          message: message,
          action: onRetryWake.map { .retryAndDismiss(retry: $0, dismiss: onDismissFailure) } ?? .dismiss(onDismissFailure)
        )
      case .signedOut(let signingIn)?:
        signedOutLine(signingIn: signingIn)
      case .refused(let message)?:
        CloudComputerWakeFailedBanner(
          message: message,
          action: onOpenCloudPage.map { .custom(title: "Open \(Brand.cloudName)", run: $0) } ?? .none
        )
      case .asleep? where showsRestingState && context == .lane:
        line(
          symbol: "moon.zzz",
          title: "Your \(Brand.cloudName) computer is asleep.",
          detail: "This is the lane as it was last saved."
        )
      case .asleep? where showsRestingState:
        line(
          symbol: "moon.zzz",
          title: "Asleep on \(Brand.cloudName)",
          detail: "You're reading the saved copy. Sending a message wakes the computer."
        )
      case .deleted?:
        deletedLine
      case .awake?, .asleep?, .waking?, nil:
        EmptyView()
      }
      if let held {
        heldLine(held)
      } else if let deleting {
        deletingSoonLine(deleting)
      }
    }
    .task(id: state == .waking && computer.macPhase != nil) {
      isSlowMacWake = false
      guard state == .waking, computer.macPhase != nil else { return }
      do { try await Task.sleep(for: cloudSlowWakeThreshold) } catch { return }
      if !Task.isCancelled { isSlowMacWake = true }
    }
  }

  private func wakingLine(title: String, detail: String, showCheckStatus: Bool = false) -> some View {
    HStack(alignment: .center, spacing: 10) {
      ProgressView()
        .controlSize(.small)
        .frame(width: 18)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(detail)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
      if showCheckStatus, let onCheckStatus {
        Button("Check status", action: onCheckStatus)
          .font(.subheadline.weight(.semibold))
          .buttonStyle(.borderless)
          .foregroundStyle(ADEColor.accent)
          .adeInspectable("CloudLane.Waking.CheckStatus")
      }
    }
    .stateLineChrome()
    .accessibilityElement(children: showCheckStatus && onCheckStatus != nil ? .contain : .combine)
    .accessibilityAddTraits(.updatesFrequently)
    .adeInspectable("CloudLane.Waking")
  }

  /// The computer lost its DAEX sign-in: what that means, and "Sign in again".
  private func signedOutLine(signingIn: Bool) -> some View {
    HStack(alignment: .center, spacing: 10) {
      Group {
        if signingIn {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: "exclamationmark.icloud")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ADEColor.warning)
            .accessibilityHidden(true)
        }
      }
      .frame(width: 18)
      VStack(alignment: .leading, spacing: 1) {
        Text(CloudMacWords.signedOutTitle(signingIn: signingIn))
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(CloudMacWords.signedOutDetail(signingIn: signingIn))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if !signingIn, let onRetryWake {
        Button(CloudMacWords.signInLabel, action: onRetryWake)
          .font(.subheadline.weight(.semibold))
          .buttonStyle(.borderless)
          .foregroundStyle(ADEColor.accent)
          .frame(minHeight: 44)
          .adeInspectable("CloudLane.SignedOut.SignIn")
      }
    }
    .stateLineChrome()
    .accessibilityElement(children: signingIn ? .combine : .contain)
    .adeInspectable("CloudLane.SignedOut")
  }

  private func line(symbol: String, title: String, detail: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 18)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(detail)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .stateLineChrome()
    .accessibilityElement(children: .combine)
    .adeInspectable("CloudLane.State")
  }

  /// The computer was deleted: what happened and what the next message (or
  /// New computer) does, with a "Why?" that opens two lines in place. When
  /// ADE can't make a new computer, the reason instead, in the warning tone.
  private var deletedLine: some View {
    let blocked = deleted.blocked != nil
    return VStack(alignment: .leading, spacing: 8) {
      deletedText(blocked: blocked)
      // Also beside a refusal: a size that can't start now is refused as a new start of it
      // is, and another size may go.
      if let sizePick {
        // Its own control, outside the combined text: VoiceOver reaches it on its own.
        CloudNewComputerSizeMenu(pick: sizePick)
          .padding(.leading, 28)
      }
    }
    .stateLineChrome()
    .adeInspectable(blocked ? "CloudLane.Blocked" : "CloudLane.Deleted")
  }

  private func deletedText(blocked: Bool) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: blocked ? "exclamationmark.icloud" : "icloud.slash")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(blocked ? ADEColor.warning : ADEColor.textSecondary)
        .frame(width: 18)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(deleted.title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Text(deleted.detail(context))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if !blocked {
          Button {
            if reduceMotion {
              whyOpen.toggle()
            } else {
              withAnimation(.snappy(duration: 0.2)) { whyOpen.toggle() }
            }
          } label: {
            Text("Why?")
              .font(.caption.weight(.semibold))
              .padding(.vertical, 4)
              .contentShape(Rectangle())
          }
          .buttonStyle(.borderless)
          .tint(ADEColor.accent)
          .accessibilityValue(whyOpen ? "Open" : "Closed")
          .adeInspectable("CloudLane.Why")
          if whyOpen {
            Text(deleted.whySentence)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .transition(.opacity)
          }
        }
      }
      Spacer(minLength: 0)
    }
    // One element: the title and what happened, then Why? (activating it
    // opens the two lines, which then read as part of it).
    .accessibilityElement(children: .combine)
  }

  private func heldLine(_ words: CloudIdleHeldWords) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 6) {
        Text(words.title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Text(words.action)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Button {
          if reduceMotion {
            heldWhyOpen.toggle()
          } else {
            withAnimation(.snappy(duration: 0.2)) { heldWhyOpen.toggle() }
          }
        } label: {
          Text("Why?")
            .font(.caption.weight(.semibold))
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .tint(ADEColor.accent)
        .accessibilityValue(heldWhyOpen ? "Open" : "Closed")
        if heldWhyOpen {
          ForEach(Array(words.why.enumerated()), id: \.offset) { _, line in
            Text(line)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          .transition(.opacity)
        }
        if let keepError {
          Text(keepError)
            .font(.caption)
            .foregroundStyle(ADEColor.danger)
            .fixedSize(horizontal: false, vertical: true)
        }
        HStack(spacing: 8) {
          Button(action: onKeep) {
            if keeping { ProgressView().controlSize(.small) } else { Text("Keep it") }
          }
          .buttonStyle(ADEKitButtonStyle())
          .adeInspectable("CloudLane.HeldKeepIt")
          // Delete anyway loses work, so it is always behind one confirm.
          Button(role: .destructive) { confirmingDelete = true } label: {
            Text("Delete anyway")
          }
          .buttonStyle(ADEKitButtonStyle(tone: .crit))
          .adeInspectable("CloudLane.HeldDelete")
        }
        .disabled(keeping)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .stateLineChrome()
    .accessibilityElement(children: .contain)
    .adeInspectable("CloudLane.Held")
    .alert(words.confirmTitle, isPresented: $confirmingDelete) {
      Button(CloudIdleHeldWords.confirmLabel, role: .destructive, action: onDeleteHeld)
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(words.confirmBody)
    }
  }

  private func deletingSoonLine(_ deleting: CloudIdleDeletingWords) -> some View {
    let when = "is deleted \(deleting.time)"
    let message: String
    if isScout || nonEmptyTrimmed(scoutName) != nil {
      let subject = nonEmptyTrimmed(scoutName) ?? "This \(Brand.botNoun)"
      message = "\(subject)'s cloud computer \(when). \(deleting.why) Its memory, skills and routines stay in your \(Brand.name) account. Your next message makes a new computer."
    } else {
      let outside = deleting.losesOutsideLane ? " Anything outside the lane's folder, such as Docker volumes and virtual machines, isn't saved either." : ""
      message = "This lane's cloud computer \(when). \(deleting.why) Its work that isn't on GitHub is saved in \(Brand.cloudName) first, and the lane and its chats stay. Files git ignores, such as .env, aren't saved.\(outside) After that, your next message makes a new computer\(deletingSizeLabel.map { " at \($0)" } ?? "")."
    }
    return HStack(alignment: .center, spacing: 10) {
      Image(systemName: "clock.badge.exclamationmark")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(message)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        if let keepError {
          Text(keepError)
            .font(.caption)
            .foregroundStyle(ADEColor.danger)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Button(action: onKeep) {
        if keeping { ProgressView().controlSize(.small) } else { Text("Keep it") }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(keeping)
      .adeInspectable("CloudLane.KeepIt")
    }
    .stateLineChrome()
    .accessibilityElement(children: .contain)
    .adeInspectable("CloudLane.DeletingSoon")
  }
}

// MARK: - A cloud lane's chat: its empty state, composer line and error banner

extension WorkChatSessionView {
  /// The held working line's words while no turn runs and only a message
  /// DAEX Cloud holds is on its way (waking computer, starting new computer,
  /// starting agent); nil otherwise.
  var cloudHeldProgress: (label: String, detail: String?)? {
    guard !isStreamingTurn, let cloudHeld, cloudHeld.isWorking else { return nil }
    return cloudHeldWorkingPresentation(
      messages: cloudHeld.messages,
      state: cloudLaneState,
      computer: cloudComputerWords,
      providerLabel: (nonEmptyTrimmed(chatSummaryContext.provider) ?? nonEmptyTrimmed(session.providerFallback)).map { providerLabel($0) },
      isLive: isLive,
      isStartingReplacement: isStartingReplacementCloudComputer
    )
  }

  /// A resting DAEX Cloud chat's composer line (offline, or any state but
  /// awake): plainly asleep (and that a send wakes it), deleted, or offline.
  /// Nil while waking, failed or refused: those show their own banner at the top.
  var cloudRestingComposerFeedback: String? {
    if cloudServerOffline {
      return "Offline — couldn't reach \(Brand.cloudName). Your draft is safe."
    }
    if cloudLaneState == .asleep {
      if cloudComputerWords.macPhase == .stopping {
        return "Mac is stopping · Send a message once it stops."
      }
      if cloudComputerWords.macPhase != nil {
        return "Mac is stopped · Send a message to start it."
      }
      if cloudComputerWords.stopping {
        return "Computer is going to sleep · Send a message to wake it."
      }
      return "Computer is asleep · Send a message to wake it."
    }
    if cloudLaneState == .deleted {
      return "Computer was deleted · Send a message to start a new one."
    }
    return nil
  }

  /// Resting DAEX Cloud chats have `hostUnreachable == true` (no live socket),
  /// so send/attachment/card errors would be hidden if left only in the top
  /// `sessionOverviewSection`. Surface them right above the composer instead.
  var showsFloatingCloudErrorBanner: Bool {
    errorMessageSnapshot != nil
      && hostUnreachable
      && (answersWakeCloudComputer || cloudLaneState != nil)
      && !suppressDomainHydrationNotices
  }

  /// The error line right above the composer of a resting DAEX Cloud chat.
  func floatingCloudErrorBanner(_ errorText: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        if let title = errorNoticeTitle {
          Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
        }
        Text(errorText)
          .font(.caption)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Button {
        $errorMessage.wrappedValue = nil
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 26, height: 26)
          .contentShape(Rectangle())
      }
      .buttonStyle(.borderless)
      .accessibilityLabel("Dismiss error")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .adeInspectable("Work.Chat.CloudErrorBanner")
  }

  /// Plain-language empty state for a DAEX Cloud chat whose computer is not
  /// yet connected: never tells a sleeping/waking chat to "Reconnect".
  @ViewBuilder
  func cloudEmptyStateSection(for state: CloudLaneState) -> some View {
    if cloudServerOffline {
      ADEEmptyStateView(
        symbol: "wifi.slash",
        title: "Can't reach \(Brand.cloudName)",
        message: "Check your connection, then try again to load this chat's saved messages."
      ) {
        if let onRetryTranscript {
          Button {
            onRetryTranscript()
          } label: {
            Label("Try again", systemImage: "arrow.clockwise")
              .font(.subheadline.weight(.semibold))
              .frame(minHeight: 44)
              .padding(.horizontal, 18)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .foregroundStyle(ADEColor.accent)
        }
      }
    } else {
      switch state {
      case .waking:
        ADEEmptyStateView(
          symbol: cloudComputerWords.macPhase != nil ? "desktopcomputer" : "cloud",
          title: cloudComputerWords.macPhase != nil
            ? cloudComputerWords.wakingTitle(isStartingReplacement: isStartingReplacementCloudComputer)
            : (isStartingReplacementCloudComputer ? "Starting a new computer…" : "Waking computer…"),
          message: cloudComputerWords.macPhase != nil
            ? cloudComputerWords.wakingDetail
            : "This lane's \(Brand.cloudName) computer is starting. Usually takes about a minute."
        ) {
          ProgressView()
            .controlSize(.regular)
            .padding(.top, 4)
        }
      case .asleep:
        if let unavailable = cloudComputerWords.unavailable {
          ADEEmptyStateView(
            symbol: "exclamationmark.icloud",
            title: CloudMacWords.unavailableLabel,
            message: unavailable
          )
        } else if cloudComputerWords.macPhase == .driveLost {
          ADEEmptyStateView(
            symbol: "exclamationmark.triangle",
            title: CloudMacPhase.driveLost.label,
            message: cloudComputerWords.macSentence ?? CloudMacWords.stateSentence("drive_lost") ?? "This Mac's drive was lost."
          )
        } else if cloudComputerWords.macPhase == .startFailed {
          ADEEmptyStateView(
            symbol: "exclamationmark.triangle",
            title: CloudMacPhase.startFailed.label,
            message: cloudComputerWords.macSentence ?? "The Mac couldn't start. Try again or send a message."
          ) {
            if let onWakeCloudComputer {
              Button("Start Mac again", action: onWakeCloudComputer)
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        } else if cloudComputerWords.macPhase != nil {
          ADEEmptyStateView(
            symbol: "desktopcomputer",
            title: cloudComputerWords.macPhase == .stopping ? "Mac is stopping" : "Mac is stopped",
            message: "No saved messages on the phone yet. Send a message below to start this lane's Mac \(CloudMacWords.startWords)."
          ) {
            if cloudComputerWords.macPhase != .stopping, let onWakeCloudComputer {
              Button("Start Mac", action: onWakeCloudComputer)
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        } else {
          ADEEmptyStateView(
            symbol: "icloud",
            title: cloudComputerWords.stopping ? "Computer is going to sleep" : "Computer is asleep",
            message: "No saved messages yet. Send a message below to wake this lane's \(Brand.cloudName) computer."
          ) {
            if !cloudComputerWords.stopping, let onWakeCloudComputer {
              Button("Wake computer", action: onWakeCloudComputer)
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
      case .deleted:
        ADEEmptyStateView(
          symbol: "icloud.slash",
          title: "Computer was deleted",
          message: sendBlockedReason ?? "No saved messages yet. Send a message below to start a new \(Brand.cloudName) computer for this lane."
        )
      case .wakeFailed(let message):
        ADEEmptyStateView(
          symbol: "exclamationmark.icloud",
          title: "Couldn't wake computer",
          message: message
        ) {
          if let onWakeCloudComputer {
            Button("Try again", action: onWakeCloudComputer)
              .buttonStyle(ADEKitButtonStyle())
          }
        }
      case .refused(let message):
        ADEEmptyStateView(
          symbol: "exclamationmark.icloud",
          title: "Can't start computer",
          message: message
        )
      case .signedOut(let signingIn):
        CloudComputerSignedOutEmptyState(signingIn: signingIn, signIn: onWakeCloudComputer)
      case .awake:
        ADEEmptyStateView(
          symbol: "icloud",
          title: "Connecting to computer…",
          message: "This lane's \(Brand.cloudName) computer is awake. Loading the chat history."
        ) {
          ProgressView()
            .controlSize(.regular)
            .padding(.top, 4)
        }
      }
    }
  }
}

/// A chat with no saved messages here, on a computer that lost its DAEX sign-in.
struct CloudComputerSignedOutEmptyState: View {
  let signingIn: Bool
  let signIn: (() -> Void)?

  var body: some View {
    ADEEmptyStateView(
      symbol: "exclamationmark.icloud",
      title: CloudMacWords.signedOutTitle(signingIn: signingIn),
      message: CloudMacWords.signedOutDetail(signingIn: signingIn)
    ) {
      if signingIn {
        ProgressView().controlSize(.regular).padding(.top, 4)
      } else if let signIn {
        Button(CloudMacWords.signInLabel, action: signIn)
          .buttonStyle(ADEKitButtonStyle())
      }
    }
  }
}

private extension View {
  /// One state line's glass card, inset from the pane's edges.
  func stateLineChrome() -> some View {
    padding(.horizontal, 14)
      .padding(.vertical, 10)
      .workChatGlass(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .padding(.horizontal, 12)
      .padding(.top, 6)
  }
}
