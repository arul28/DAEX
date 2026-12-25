import SwiftUI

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
  /// Chat link state: when reconnecting/offline while the computer is awake,
  /// smoothly switches the status dot from green to pulsing amber.
  var connectionState: WorkChatHeaderConnectionState = .connected
  /// Name of the scout or subject owning this computer (when it has no lane).
  var displayName: String? = nil
  /// Optional chat session id: when set, any live borrowed DAEX Cloud computers
  /// owned by this chat appear beside the lane's computer (or alone on a local chat).
  var chatId: String? = nil
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = AccountCloudStore.shared
  @ObservedObject private var sleeps = CloudLaneSleepRequests.shared
  @ObservedObject private var computerActions = CloudComputerActions.shared
  @ObservedObject private var botsStore = BotsStore.shared
  @State private var open = false
  @State private var openBorrowed: CloudBorrowedSheetTarget?
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var syncService: SyncService { syncPublishes.service }

  private struct CloudBorrowedSheetTarget: Identifiable {
    let id: String
  }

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
    /// Whether the status dot pulses (e.g. while reconnecting).
    var dotPulsing = false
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
    let isAwakeReconnecting = power == .awake && connectionState == .reconnecting
    let isAwakeOffline = power == .awake && connectionState == .offline
    let dotColor: Color?
    switch power {
    case .awake:
      dotColor = (isAwakeReconnecting || isAwakeOffline) ? ADEColor.warning : ADEColor.success
    case .asleep, .stopping: dotColor = ADEColor.textMuted
    case .waking, .trouble: dotColor = ADEColor.warning
    }
    let word: String
    if isAwakeReconnecting {
      word = "Reconnecting…"
    } else if isAwakeOffline {
      word = "Offline"
    } else if case .signedOut(let signingIn)? = state {
      word = signingIn ? "Signing in" : CloudMacWords.signedOutLabel
    } else if computer.unavailable != nil && power == .trouble {
      word = CloudMacWords.unavailableLabel
    } else {
      word = power.text(macPhase: computer.macPhase, updating: computer.updating)
    }
    return Shown(
      word: word,
      symbol: symbol,
      dim: power == .asleep || power == .stopping,
      mac: mac,
      dotColor: dotColor,
      dotPulsing: isAwakeReconnecting,
      waking: power == .waking,
      trouble: power == .trouble
    )
  }

  private func shown(forBorrowed instance: CloudServerInstance) -> Shown {
    let computer = CloudLaneComputerWords(instance)
    let mac = instance.isMac
    let signingIn = computerActions.isSigningIn(instance.id)
    let power = cloudBorrowedPower(
      instance: instance,
      stopAsked: sleeps.isAsked(instance.id),
      signingIn: signingIn
    )
    let symbol = power == .trouble ? "exclamationmark.icloud" : (mac ? "apple.logo" : "icloud")
    let dotColor: Color?
    switch power {
    case .awake: dotColor = ADEColor.success
    case .asleep, .stopping: dotColor = ADEColor.textMuted
    case .waking, .trouble: dotColor = ADEColor.warning
    }
    let word: String
    if instance.signedOut && instance.unavailable == nil {
      word = signingIn ? "Signing in" : CloudMacWords.signedOutLabel
    } else if computer.unavailable != nil && power == .trouble {
      word = CloudMacWords.unavailableLabel
    } else {
      word = power.text(macPhase: computer.macPhase, updating: computer.updating)
    }
    return Shown(
      word: word,
      symbol: symbol,
      dim: power == .asleep || power == .stopping,
      mac: mac,
      dotColor: dotColor,
      dotPulsing: false,
      waking: power == .waking,
      trouble: power == .trouble
    )
  }

  var body: some View {
    let borrowed = syncService.cloudBorrowedInstances(forChatId: chatId)
    let chatOnCloud = fleetKey.map { syncService.isCloudFleetKey($0) } == true
    if shown != nil || !borrowed.isEmpty {
      if inToolbar {
        Group {
          if let shown, let fleetKey {
            laneButton(shown, fleetKey: fleetKey)
          }
          ForEach(borrowed, id: \.id) { runner in
            borrowedButton(runner, hostsSheet: runner.id == borrowed.first?.id, chatOnCloud: chatOnCloud)
          }
        }
      } else {
        HStack(spacing: 8) {
          if let shown, let fleetKey {
            laneButton(shown, fleetKey: fleetKey)
          }
          ForEach(borrowed, id: \.id) { runner in
            borrowedButton(runner, hostsSheet: false, chatOnCloud: chatOnCloud)
          }
        }
        .sheet(item: $openBorrowed) { target in
          CloudLaneStatusSheet(
            fleetKey: fleetKey ?? "",
            inTerminal: inTerminal,
            turnRunning: turnRunning,
            borrowedInstanceId: target.id,
            chatRunsOnCloudComputer: chatOnCloud
          )
        }
      }
    }
  }

  @ViewBuilder
  private func laneButton(_ shown: Shown, fleetKey: String) -> some View {
    let instance = syncService.cloudServerInstance(fleetKey: fleetKey)
    let due = store.deletingSoon(instanceId: instance?.id) != nil
    let resolvedDisplayName = nonEmptyTrimmed(displayName)
      ?? botsStore.cloudScout(
        instanceId: instance?.id,
        machineKey: instance?.machineKey ?? syncService.cloudAccountMachineKey(fleetKey: fleetKey)
      )?.name
    let subjectName = resolvedDisplayName ?? nonEmptyTrimmed(instance?.laneName)
    let noun = shown.mac ? CloudMacWords.name : "\(Brand.cloudName) computer"
    let subjectPrefix = subjectName.map { "\(noun) of \($0)" } ?? noun
    let accessibilityStateLabel = "\(subjectPrefix), \(shown.word.lowercased())\(due ? ". Deleted soon because it isn't used" : "")"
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
        problemRetry: shown.retry,
        displayName: resolvedDisplayName
      )
    }
  }

  @ViewBuilder
  private func borrowedButton(_ runner: CloudServerInstance, hostsSheet: Bool, chatOnCloud: Bool) -> some View {
    let runnerShown = shown(forBorrowed: runner)
    let due = store.deletingSoon(instanceId: runner.id) != nil
    let osWord = runner.isMac ? "Mac" : "Linux"
    let noun = runner.isMac ? "Borrowed \(CloudMacWords.name)" : "Borrowed \(Brand.cloudName) computer"
    let accessibilityStateLabel = "\(noun), \(runnerShown.word.lowercased())\(due ? ". Deleted soon because it isn't used" : "")"
    let button = Group {
      if inToolbar {
        Button { ADEHaptics.light(); openBorrowed = CloudBorrowedSheetTarget(id: runner.id) } label: {
          Label("\(osWord) · borrowed · \(runnerShown.word)", systemImage: runnerShown.symbol)
            .foregroundStyle(runnerShown.trouble || due ? ADEColor.warning : (runnerShown.dim ? ADEColor.textSecondary : ADEColor.textPrimary))
        }
        .accessibilityLabel(accessibilityStateLabel)
        .accessibilityHint("Shows this borrowed computer's state and actions.")
        .accessibilityIdentifier("Work.Chat.Header.CloudBorrowed.\(runner.id)")
      } else {
        Button { ADEHaptics.light(); openBorrowed = CloudBorrowedSheetTarget(id: runner.id) } label: {
          if showsPill {
            statePill(runnerShown, due: due, borrowed: true)
          } else {
            circle(runnerShown, due: due)
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityStateLabel)
        .accessibilityHint("Shows this borrowed computer's state and actions.")
        .accessibilityIdentifier("Work.Chat.Header.CloudBorrowed.\(runner.id)")
      }
    }
    if hostsSheet {
      button.sheet(item: $openBorrowed) { target in
        CloudLaneStatusSheet(
          fleetKey: fleetKey ?? "",
          inTerminal: inTerminal,
          turnRunning: turnRunning,
          borrowedInstanceId: target.id,
          chatRunsOnCloudComputer: chatOnCloud
        )
      }
    } else {
      button
    }
  }

  /// The glass pill: the kind's mark, "Linux · Awake" (or "Mac · borrowed · On"), the state dot.
  private func statePill(_ shown: Shown, due: Bool, borrowed: Bool = false) -> some View {
    let osWord = shown.mac ? "Mac" : "Linux"
    let text = borrowed ? "\(osWord) · borrowed · \(shown.word)" : "\(osWord) · \(shown.word)"
    return HStack(spacing: 7) {
      mark(shown, size: 14)
      Text(text)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(shown.dim ? ADEColor.textSecondary : ADEColor.textPrimary)
        .lineLimit(1)
        .contentTransition(.opacity)
      if shown.waking {
        Image(systemName: "ellipsis").font(.caption.weight(.bold)).foregroundStyle(ADEColor.warning)
      } else if let dotColor = shown.dotColor, !shown.trouble {
        WorkPulsingStatusDot(color: dotColor, size: 7, pulsing: shown.dotPulsing)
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
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: connectionState)
  }

  /// The kind's mark: a warning cloud for trouble, the Apple mark, or the
  /// DAEX Cloud logo; dimmed while it rests.
  @ViewBuilder
  private func mark(_ shown: Shown, size: CGFloat) -> some View {
    Group {
      if shown.trouble {
        Image(systemName: shown.symbol).font(.system(size: size, weight: .semibold)).foregroundStyle(ADEColor.warning)
      } else if shown.mac {
        Image(systemName: "apple.logo").font(.system(size: size, weight: .semibold)).foregroundStyle(shown.dim ? ADEColor.textSecondary : ADEColor.textPrimary)
      } else {
        CloudLogo(size: size - 2)
      }
    }
    .opacity(shown.dim && !shown.mac ? 0.6 : 1)
  }

  /// The round mark with its state dot, for a narrow header.
  private func circle(_ shown: Shown, due: Bool) -> some View {
    mark(shown, size: 16)
      .frame(width: 44, height: 44)
      .contentShape(Circle())
      .workChatGlass(in: Circle(), interactive: true)
    .overlay(alignment: .bottomTrailing) {
      if shown.waking {
        ProgressView()
          .controlSize(.mini)
          .scaleEffect(0.7)
          .offset(x: -5, y: -5)
          .accessibilityHidden(true)
      } else if let dotColor = shown.dotColor, !shown.trouble {
        WorkPulsingStatusDot(color: dotColor, size: 7, pulsing: shown.dotPulsing)
          .offset(x: -7, y: -7)
          .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: connectionState)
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
