import Combine
import Observation
import SwiftUI
import UIKit

/// Shared between the chat chrome and the terminal. Keep PTY output and
/// draft edits out of the destination's observation graph.
@MainActor @Observable
final class TerminalHeaderState {
  var statusColor = ADEColor.textMuted
  var flashing = false
  var hasExited = false
  var relaunchRevision = 0
}

func terminalIsAgentCli(_ session: TerminalSessionSummary) -> Bool {
  session.tracked && !isChatSession(session) && isWorkAgentToolType(session.toolType)
}

struct TerminalStatusDot: View {
  let header: TerminalHeaderState

  var body: some View {
    Circle()
      .fill(header.statusColor)
      .frame(width: 7, height: 7)
      .scaleEffect(header.flashing ? 1.6 : 1)
      .accessibilityHidden(true)
  }
}

struct TerminalMessageToggle: View {
  let header: TerminalHeaderState
  var inToolbar = false
  @SavedSetting("ade.work.cliMessageBar") private var messageBarOn = true

  var body: some View {
    if !header.hasExited {
      let symbol = messageBarOn ? "text.bubble.fill" : "text.bubble"
      let label = messageBarOn ? "Hide message bar and type in terminal" : "Show message bar"
      Button { messageBarOn.toggle() } label: {
        if inToolbar {
          Label(label, systemImage: symbol)
        } else {
          WorkChatGlassCircleLabel(systemName: symbol, tint: messageBarOn ? ADEColor.accent : ADEColor.textPrimary)
        }
      }
      .accessibilityLabel(label)
      .accessibilityIdentifier("Work.Terminal.MessageBarToggle")
    }
  }
}

/// Full-bleed native terminal for a CLI session: SwiftTerm emulation, offset
/// streamed PTY output, tap-to-focus keyboard input, on-demand scrollback
/// paging, and phone-driven PTY resize.
struct TerminalSessionScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  var syncService: SyncService { syncPublishes.service }
  let session: TerminalSessionSummary
  let header: TerminalHeaderState
  let remoteTerminal: WorkRemoteTerminalContext?
  let refreshScheduledWork: @MainActor () async -> Void
  let openChildSession: @MainActor (String) -> Void
  @Binding var actionError: String?
  @Environment(\.scenePhase) private var scenePhase
  #if DEBUG
  @Environment(\.cliPreview) private var cliPreview
  #endif
  @State private var liveStatus: TerminalCliStatus?
  private var cliStatus: TerminalCliStatus { liveStatus ?? TerminalCliStatus(session) }

  @StateObject private var controller = TerminalSessionController()
  /// The session's machine, fixed when the screen opens. Nil for an older
  /// pairing with no machine identity.
  @State private var sessionMachineKey: String?
  /// Whether the connection the screen streams over still serves the
  /// session's machine. Raw terminal input needs this live link.
  @State private var linkLive = true
  /// That connection is being dialed again after a return to the app. The
  /// screen stays as it was; only the stream follows `linkLive`.
  @State private var linkResuming = false
  /// The remote terminal's controller is active on the machine's light link.
  @State private var remoteTerminalActivated = false
  @State private var pasteboardHasStrings = false
  @State private var showReconnectingCaption = false
  @SavedSetting("ade.work.cliMessageBar") private var messageBarOn = true
  /// The draft outlives the bar. Only the bar reads its observable fields,
  /// keeping keystrokes out of the terminal's rendering path.
  @State private var messageDraft = TerminalMessageDraft()
  @State private var messageBarFocusRequest = 0
  @State private var inputHeight: CGFloat = 0
  @State private var pendingInputs: [WorkPendingInputItem] = []

  private var bottomIgnoredEdges: Edge.Set {
    // The glass composer supplies its own bottom gap. Keep the keyboard
    // safe area and the native insets for the raw key row and resume bar.
    if controller.hasExited { return [] }
    if isAgentCli && messageBarOn { return .bottom }
    return controller.hasKeyboardFocus || isAgentCli ? [] : .bottom
  }

  private let pasteboardPublisher: NotificationCenter.Publisher =
    NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)

  var body: some View {
    lifecycleDecorated
      .adeAnalyticsScreen(.terminal)
      .onChange(of: controller.hasKeyboardFocus) { _, focused in
        if focused { refreshPasteboardState() }
      }
      .onReceive(pasteboardPublisher) { _ in refreshPasteboardState() }
  }

  /// The ADE Cloud computer or active borrowed runner of a tracked agent CLI on
  /// screen. A CLI on a cloud computer covers its own machine; a lane's CLI
  /// shares one active runner with its lane, chosen stably (most recently used
  /// here when the summary records it).
  private var sponsoredViewerInstanceId: String? {
    guard isWatchedAgentCli else { return nil }
    if syncService.isCloudFleetKey(sessionMachineKey) {
      return syncService.cloudServerInstance(fleetKey: sessionMachineKey)?.id
    }
    return syncService.cloudActiveRunner(
      forChatId: session.id,
      laneId: session.laneId,
      personalChat: false,
      recentWork: syncService.chatSummaryCache[session.id]?.remoteWork ?? []
    )?.id
  }

  private var lifecycleDecorated: some View {
    chromeDecorated
      .task(id: session.id) { handleAppear() }
      // The roster is a fallback until the session itself answers. Its
      // snapshots can lag both work.getSession and a successful action.
      .onChange(of: session.id) { _, _ in liveStatus = nil }
      .onChange(of: statusColor, initial: true) { _, color in header.statusColor = color }
      .onChange(of: controller.hasExited, initial: true) { _, exited in header.hasExited = exited }
      .onChange(of: header.relaunchRevision) { _, _ in controller.reattachAfterRestart() }
      .onChange(of: messageBarOn) { _, visible in
        guard isAgentCli, !controller.hasExited else { return }
        if visible {
          controller.dismissKeyboard()
          messageBarFocusRequest += 1
        } else {
          controller.focusKeyboard()
        }
      }
      .onDisappear {
        controller.deactivate()
        remoteTerminalActivated = false
      }
      .onChange(of: syncService.connectionState) { (_, _: RemoteConnectionState) in refreshLinkLive() }
      .onChange(of: syncService.presentedLink) { (_, _: SyncPresentedLink) in refreshLinkLive() }
      .onChange(of: syncService.workspaceMachineKey) { (_, _: String?) in refreshLinkLive() }
      .onReceive(fleetPublisher) { _ in
        activateRemoteTerminalWhenLinked()
        refreshLinkLive()
      }
      .onChange(of: linkLive) { (_, live: Bool) in
        controller.handleConnectionChange(isConnected: live)
      }
      .onChange(of: controller.bellPulse) { (_, _: Int) in flashStatusDot() }
      .onChange(of: controller.blockedInputPulse) { (_, _: Int) in showReconnectingCaption = true }
      .task(id: showReconnectingCaption) { await hideReconnectingCaptionSoon() }
  }

  private var chromeDecorated: some View {
    GeometryReader { surface in
      let target = TerminalAgentTarget(
        sync: syncService, sessionId: session.id, machineKey: sessionMachineKey,
        projectId: remoteTerminal?.projectId, live: linkLive
      )
      let hold = cliStatus.signIn
      let canCompose = !controller.hasExited && hold == nil
      let blocked = isAgentCli && workChatComposerBlocksFreeformInput(pendingInputs)
      let hidePrompt = messageBarOn && canCompose && blocked
      let visibleHeight = hidePrompt ? 0 : inputHeight
      terminalStack(target: target)
        // Populate the existing Chat Info badge on entry and reconnect, independently of PTY output.
        .task(id: isAgentCli && scenePhase == .active && target.live && target.ownsRoute ? target : nil) {
          guard isAgentCli, scenePhase == .active, target.live, target.ownsRoute else { return }
          await refreshScheduledWork()
        }
        .background(Color.black.ignoresSafeArea())
        // Only the bottom controls reserve space. A blocking request covers
        // the mounted bar without changing SwiftTerm's row count.
        .safeAreaInset(edge: .bottom, spacing: 0) {
          VStack(spacing: 0) {
            if isAgentCli, !hidePrompt, let key = sessionMachineKey, syncService.isCloudFleetKey(key),
               let accountKey = syncService.cloudAccountMachineKey(fleetKey: key) {
              CloudQueuedMessagesView(
                accountMachineKey: accountKey, chatId: session.id,
                onPutBack: canCompose && !blocked ? putBack : nil, failuresOnly: true
              )
              .textSelection(.enabled)
              .adeReplayMasked()
            }
            if let hold, !controller.hasExited {
              TerminalSignInHold(
                target: target, need: hold, provider: providerFamilyKey(hold.provider ?? session.resumeMetadata?.provider ?? runtimeLabel),
                instanceId: session.resumeMetadata?.launch.instanceId ?? session.resumeMetadata?.instanceId
              ) { signedIn in
                // A running CLI can be replaced while the release is in flight,
                // even if the status refresh has already cleared this hold.
                if signedIn, hold.reason != "no-login" { controller.reattachAfterRestart() }
                guard cliStatus.signIn == hold else { return }
                var next = cliStatus
                next.signIn = nil
                liveStatus = next
                if !messageBarOn { controller.makeTerminalView().becomeFirstResponder() }
              }
              .id([session.id, hold.provider, hold.reason, hold.since])
            } else if controller.hasExited {
              resumeBar
            } else if isAgentCli && messageBarOn {
              TerminalMessageBar(
                draft: messageDraft, target: target, runtimeLabel: session.resumeMetadata?.provider ?? runtimeLabel,
                blocked: hidePrompt, focusRequest: messageBarFocusRequest, busy: cliStatus.running,
                send: { text, refs, id in await sendMessage(text, attachments: refs, clientMessageId: id) }
              )
              .equatable()
              .workComposerHidden(hidePrompt, reserveSpace: true)
            } else if controller.hasKeyboardFocus {
              TerminalSessionKeyBar(controller: controller, pasteboardHasStrings: pasteboardHasStrings,
                                    showReconnectingCaption: showReconnectingCaption)
            }
          }
          .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { inputHeight = $0 }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .bottom) {
          VStack(spacing: 6) {
            if let actionError {
              HStack {
                Text(actionError).font(.caption).foregroundStyle(ADEColor.warningText)
                Spacer()
                Button("Dismiss") { self.actionError = nil }
              }
              .padding(.horizontal, 12)
            }
            if isAgentCli && !controller.hasExited {
              TerminalCliInputs(
                target: target, openChildSession: openChildSession, provider: runtimeLabel, active: scenePhase == .active,
                height: surface.size.height, inputHeight: visibleHeight,
                liveStatus: $liveStatus, actionError: $actionError, pending: $pendingInputs
              )
            }
          }
          .padding(.bottom, visibleHeight > 0 ? visibleHeight + 6 : workChatComposerBottomGap)
        }
    }
    .ignoresSafeArea(.container, edges: bottomIgnoredEdges)
  }

  private func terminalStack(target: TerminalAgentTarget) -> some View {
    VStack(spacing: 0) {
      if isAgentCli, let parent = cliStatus.parent, let kind = cliStatus.kind, kind != .legacyUntyped {
        TerminalCliLineage(
          target: target, session: session, parent: parent, kind: kind, actionError: $actionError
        ) { updated in
          guard cliStatus.parent == parent else { return }
          var next = cliStatus
          next.kind = updated
          liveStatus = next
        }
        .id(parent)
      }
      SwiftTermSessionView(controller: controller)
        .adeReplayMasked()
        // A little air between the text and the screen's (or the column's)
        // edge; the black runs on behind it.
        .padding(.horizontal, 6)
        .overlay {
          terminalLoadOverlay
        }
        .overlay(alignment: .top) {
          if controller.isLoadingHistory {
            TerminalHistoryShimmer()
          }
        }
        .overlay(alignment: .top) {
          if isWatchedAgentCli && cliStatus.signIn == nil && linkLive && !controller.hasExited {
            TerminalCliSponsoredOverlay(
              instanceId: sponsoredViewerInstanceId, sessionId: session.id, controller: controller,
              hasPendingInputs: !pendingInputs.isEmpty
            )
              .id(session.id)
          }
        }
        .overlay(alignment: .bottomTrailing) {
          if !controller.isPinnedToBottom {
            livePill
              .padding(.trailing, 14)
              .padding(.bottom, 14)
          }
        }
    }
  }

  @ViewBuilder
  private var terminalLoadOverlay: some View {
    if controller.hasExited {
      EmptyView()
    } else if controller.hasPainted, let subscribeError = controller.subscribeError {
      // A painted screen keeps its text; a bar says the stream stopped.
      HStack(spacing: 10) {
        Text(subscribeError)
          .font(.caption)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Spacer(minLength: 8)
        Button("Retry") {
          controller.retrySubscribe()
        }
        .buttonStyle(.borderedProminent)
        .tint(ADEColor.accent)
        .controlSize(.small)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .background(Color.black.opacity(0.85))
      .frame(maxHeight: .infinity, alignment: .top)
    } else if controller.hasPainted {
      EmptyView()
    } else if let subscribeError = controller.subscribeError {
      VStack(spacing: 12) {
        Text("Couldn’t load this terminal")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(subscribeError)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .multilineTextAlignment(.center)
          .padding(.horizontal, 24)
        Button("Retry") {
          controller.retrySubscribe()
        }
        .buttonStyle(.borderedProminent)
        .tint(ADEColor.accent)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Color.black.opacity(0.72))
    } else if !controller.isSubscribed {
      ProgressView()
        .controlSize(.regular)
        .tint(.white)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.opacity(0.35))
    }
  }

  private func putBack(_ text: String) {
    messageDraft.text = messageDraft.text.isEmpty ? text : messageDraft.text + "\n" + text
    messageBarOn = true
    controller.dismissKeyboard()
    messageBarFocusRequest += 1
  }

  private func handleAppear() {
    #if DEBUG
    if let cliPreview {
      controller.showPreview(cliPreview.transcript)
      if cliPreview == .active { messageDraft.text = "Include the test results, too." }
      return
    }
    #endif
    activateTerminal()
    pasteboardHasStrings = controller.pasteboardHasStrings
    refreshLinkLive()
  }

  /// Activates the controller on the terminal's transport. A remote terminal
  /// waits for its machine's light link. It activates once, when the link exists.
  private func activateTerminal() {
    if let remoteTerminal {
      sessionMachineKey = remoteTerminal.machineKey
      guard !remoteTerminalActivated, let connection = remoteConnection else { return }
      connection.setTerminalScope(
        sessionId: session.id,
        projectId: remoteTerminal.projectId,
        rootPath: remoteTerminal.rootPath
      )
      controller.activate(transport: connection, sessionId: session.id, sessionStatus: session.status)
      remoteTerminalActivated = true
    } else {
      sessionMachineKey = syncService.workspaceMachineKey
      controller.activate(transport: syncService, sessionId: session.id, sessionStatus: session.status)
    }
  }

  /// A fleet change can bring a remote terminal's light link. Activate then.
  private func activateRemoteTerminalWhenLinked() {
    guard remoteTerminal != nil else { return }
    activateTerminal()
  }

  /// The light link of the session's machine, when the session is on another one.
  private var remoteConnection: MachineConnection? {
    remoteTerminal.flatMap { syncService.machineFleet?.connection(for: $0.machineKey) }
  }

  /// Fires when a machine's light link or the project connection changes.
  private var fleetPublisher: AnyPublisher<Void, Never> {
    guard let fleet = syncService.machineFleet else {
      return Empty<Void, Never>().eraseToAnyPublisher()
    }
    return fleet.$machines.map { _ in () }.eraseToAnyPublisher()
  }

  /// The screen's connection is live only while it still serves the
  /// session's machine. After a focus change the project connection serves
  /// another machine, and the screen shows offline instead of sending there.
  private func refreshLinkLive() {
    let live: Bool
    let resuming: Bool
    if remoteTerminal != nil {
      live = remoteConnection?.canStreamTerminals ?? false
      resuming = remoteConnection?.presentedLink == .resuming
    } else if let sessionMachineKey {
      live = syncService.connectionState == .connected
        && syncService.workspaceMachineKey == sessionMachineKey
        && syncService.workspaceSocketMachineKey == sessionMachineKey
      resuming = syncService.presentedLink == .resuming
        && syncService.workspaceMachineKey == sessionMachineKey
    } else {
      live = syncService.connectionState == .connected
      resuming = syncService.presentedLink == .resuming
    }
    if linkLive != live { linkLive = live }
    if linkResuming != resuming { linkResuming = resuming }
  }

  /// The state of the connection this terminal streams over, as it is drawn.
  private var terminalConnectionState: RemoteConnectionState {
    #if DEBUG
    if cliPreview != nil { return .connected }
    #endif
    guard remoteTerminal != nil || sessionMachineKey != nil else { return syncService.presentedConnectionState }
    return linkLive ? .connected : .disconnected
  }

  private func refreshPasteboardState() {
    pasteboardHasStrings = controller.pasteboardHasStrings
  }

  private func hideReconnectingCaptionSoon() async {
    guard showReconnectingCaption else { return }
    try? await Task.sleep(nanoseconds: 1_600_000_000)
    guard !Task.isCancelled else { return }
    showReconnectingCaption = false
  }

  private func flashStatusDot() {
    header.flashing = true
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 140_000_000)
      withAnimation(.easeOut(duration: 0.4)) {
        header.flashing = false
      }
    }
  }

  private var runtimeLabel: String {
    let raw = session.toolType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return raw.isEmpty ? "shell" : raw
  }

  private var statusColor: Color {
    if controller.hasExited {
      return ADEColor.textMuted
    }
    if linkResuming {
      return controller.subscribeError == nil ? ADEColor.success : ADEColor.warning
    }
    switch terminalConnectionState {
    case .connected:
      return controller.isSubscribed ? ADEColor.success : ADEColor.warning
    case .connecting:
      return ADEColor.warning
    case .disconnected, .error:
      return ADEColor.textMuted
    }
  }

  // MARK: - Live pill

  private var livePill: some View {
    Button {
      controller.scrollToLive()
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "arrow.down")
          .font(.system(size: 10, weight: .bold))
        Text(controller.liveChunksWhileScrolledUp > 0 ? "Live \(controller.liveChunksWhileScrolledUp)" : "Live")
          .font(.system(size: 12, weight: .semibold, design: .monospaced))
      }
      .foregroundStyle(ADEColor.textPrimary)
      .padding(.horizontal, 12)
      .padding(.vertical, 7)
      .background(.ultraThinMaterial, in: Capsule())
      .overlay(Capsule().stroke(ADEColor.glassBorder, lineWidth: 0.6))
    }
    .buttonStyle(.plain)
  }

  // MARK: - Resume bar

  /// Whether the host can relaunch this session's runtime: agent CLI sessions
  /// carry resume metadata; plain shells do not.
  private var sessionIsResumable: Bool {
    terminalSessionHasResumeTarget(session)
  }

  private var resumeBar: some View {
    VStack(spacing: 6) {
      if let resumeError = controller.resumeError {
        Text(resumeError)
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.warning)
          .lineLimit(2)
          .padding(.horizontal, 12)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      HStack(spacing: 10) {
        Text("Session ended")
          .font(.system(size: 13, weight: .medium, design: .monospaced))
          .foregroundStyle(ADEColor.textMuted)
        Spacer(minLength: 0)
        if sessionIsResumable {
          Button {
            controller.resume()
          } label: {
            HStack(spacing: 6) {
              if controller.isResuming {
                ProgressView()
                  .controlSize(.small)
                  .tint(.white)
              } else {
                Image(systemName: "arrow.counterclockwise")
                  .font(.system(size: 11, weight: .bold))
              }
              Text(controller.isResuming ? "Resuming…" : "Resume")
                .font(.system(size: 13, weight: .semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(ADEColor.accent, in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(controller.isResuming)
        }
      }
      .padding(.horizontal, 12)
      if isPlainShell, remoteTerminal == nil, linkLive || linkResuming {
        WorkShellAgentSessions(shell: session)
      }
    }
    .padding(.top, 8)
    .padding(.bottom, 8)
    .background(ADEColor.recessedBackground.opacity(0.92))
    .overlay(alignment: .top) {
      Rectangle().fill(ADEColor.glassBorder).frame(height: 0.5)
    }
  }

  private var isPlainShell: Bool {
    let raw = session.toolType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return raw.isEmpty || raw == "shell"
  }

  // MARK: - Message bar

  private var isAgentCli: Bool { terminalIsAgentCli(session) }

  private var isWatchedAgentCli: Bool {
    let raw = session.toolType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return session.tracked && !raw.isEmpty && raw != "shell" && !raw.hasSuffix("-chat")
  }

  /// Sends the message to the session's own computer, which types it at the
  /// CLI's prompt only once that prompt is free. The bar keeps the text unless
  /// the computer has it.
  private func sendMessage(_ text: String, attachments: [AgentChatFileRef], clientMessageId: String) async -> TerminalMessageSendResult {
    if let target = syncService.cloudCliQueueTarget(sessionId: session.id, machineKey: sessionMachineKey, attachments: attachments) {
      switch await AccountCloudStore.shared.queueSend(
        machineKey: target.machineKey, chatId: target.chatId, messageId: clientMessageId, text: text, using: syncService
      ) {
      case .queued:
        return .queued("Queued while \(Brand.cloudName) wakes the computer")
      case .routeMissing, .botComputerGone:
        return .kept("\(Brand.cloudName) can't continue this CLI yet. Continue it from \(Brand.name) on a computer.")
      case .refused(let message), .failed(let message):
        return .kept(message)
      }
    }
    do {
      let outcome: WorkCliTypeOutcome
      if remoteTerminal != nil {
        // Dialing again after a return to the app: the send waits for it.
        guard let connection = remoteConnection, connection.presentedLink.showsLive else {
          return .kept("That computer isn't connected. Your message stays here; send it once it reconnects.")
        }
        outcome = try await connection.typeIntoCli(sessionId: session.id, text: text, attachments: attachments, clientMessageId: clientMessageId)
      } else {
        // Connected to a different computer than this session's: a send would
        // reach the wrong one.
        if sessionMachineKey != nil, syncService.connectionState == .connected, !linkLive {
          return .kept("This session's computer isn't the one connected now. Switch back to it to send.")
        }
        outcome = try await syncService.typeIntoCli(sessionId: session.id, text: text, attachments: attachments, clientMessageId: clientMessageId)
      }
      switch outcome {
      case .delivered:
        return .sent(nil)
      case .typedAtOnce:
        return .sent("Typed now. \(Brand.name) can't tell when \(runtimeLabel) is free, so it didn't wait.")
      case .heldUntilFree:
        // Held for the next free prompt: a turn still running, a menu the CLI
        // is showing, or an earlier queued message going first.
        return .queued("Queued for the next free prompt")
      case .queuedOffline:
        // Also on a live link, behind an earlier message.
        return .queued("Queued on this phone")
      case .ended:
        return .kept("This CLI has ended. Resume it to continue.")
      }
    } catch {
      CrashReporting.capture(error, context: ["area": "cli.type"], withText: false)
      return .kept(error.localizedDescription)
    }
  }

}

/// The same SwiftTerm shortcuts for Work sessions and private sign-in terminals.
struct TerminalSessionKeyBar: View {
  @ObservedObject var controller: TerminalSessionController
  let pasteboardHasStrings: Bool
  var showReconnectingCaption = false
  var status: String? = nil
  var ready = true
  var pasteTint = ADEColor.accent
  var restart: (() -> Void)? = nil

  var body: some View {
    VStack(spacing: 6) {
      if showReconnectingCaption || pasteboardHasStrings || status != nil {
        HStack {
          if let status {
            Text(status).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
          } else if showReconnectingCaption {
            Text(controller.inputStatusMessage ?? "Reconnecting")
              .font(.caption2.weight(.medium))
              .foregroundStyle(ADEColor.warning)
          }
          Spacer(minLength: 0)
          if let restart {
            Button("Restart", action: restart).font(.caption.weight(.medium))
          }
          if pasteboardHasStrings || restart != nil {
            pasteChip.disabled(!ready || !pasteboardHasStrings)
          }
        }
        .padding(.horizontal, 12)
      }
      keyBar
        .modifier(ADEShakeEffect(animatableData: CGFloat(controller.blockedInputPulse)))
        .animation(.linear(duration: 0.3), value: controller.blockedInputPulse)
    }
    .padding(.top, 6)
    .padding(.bottom, 6)
    .background(ADEColor.recessedBackground.opacity(0.92))
    .overlay(alignment: .top) {
      Rectangle().fill(ADEColor.glassBorder).frame(height: 0.5)
    }
  }

  private var pasteChip: some View {
    Button {
      controller.pasteFromClipboard()
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "doc.on.clipboard")
          .font(.system(size: 10, weight: .semibold))
        Text("Paste")
          .font(.system(size: 12, weight: .semibold))
      }
      .foregroundStyle(pasteTint)
      .padding(.horizontal, 10)
      .padding(.vertical, 5)
      .background(pasteTint.opacity(0.12), in: Capsule())
    }
    .buttonStyle(.plain)
  }

  private var keyBar: some View {
    HStack(spacing: 4) {
      keyButton("esc", sends: "\u{1B}")
      keyButton("⇥", sends: "\t")
      // Back-tab (ESC[Z) — cycles permission modes in Claude Code.
      keyButton("⇧⇥", sends: "\u{1B}[Z")
      ctrlButton
      keyButton("↑", sends: "\u{1B}[A")
      keyButton("↓", sends: "\u{1B}[B")
      keyButton("←", sends: "\u{1B}[D")
      keyButton("→", sends: "\u{1B}[C")
      keyButton("⏎", sends: "\r")
      // Backslash + return: newline in agent TUIs (Claude Code treats `\`
      // + Enter as soft return) and line continuation in shells.
      keyButton("⇧⏎", sends: "\\\r")
      overflowMenu
      dismissKeyboardButton
    }
    .padding(.horizontal, 6)
    .disabled(controller.hasExited || !ready)
    .opacity(controller.hasExited || !ready ? 0.4 : 1)
  }

  private func keyButton(_ label: String, sends data: String) -> some View {
    Button {
      controller.sendKeySequence(data)
    } label: {
      Text(label)
        .font(.system(size: label.count > 1 && label != "esc" ? 11 : 13, weight: .semibold, design: .monospaced))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, minHeight: 32)
        .background(ADEColor.textPrimary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .stroke(ADEColor.border.opacity(0.28), lineWidth: 0.6)
        )
    }
    .buttonStyle(.plain)
  }

  private var dismissKeyboardButton: some View {
    Button {
      controller.dismissKeyboard()
    } label: {
      Image(systemName: "keyboard.chevron.compact.down")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, minHeight: 32)
        .background(ADEColor.textPrimary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .stroke(ADEColor.border.opacity(0.28), lineWidth: 0.6)
        )
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Hide keyboard")
  }

  private var ctrlButton: some View {
    Button {
      controller.toggleCtrl()
    } label: {
      Text("⌃")
        .font(.system(size: 14, weight: .bold, design: .monospaced))
        .foregroundStyle(controller.ctrlArmed ? Color.white : ADEColor.textPrimary)
        .frame(maxWidth: .infinity, minHeight: 32)
        .background(
          controller.ctrlArmed ? AnyShapeStyle(ADEColor.accent) : AnyShapeStyle(ADEColor.textPrimary.opacity(0.06)),
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .stroke(controller.ctrlArmed ? ADEColor.accent : ADEColor.border.opacity(0.28), lineWidth: 0.6)
        )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(controller.ctrlArmed ? "Control armed" : "Control")
  }

  private var overflowMenu: some View {
    ADEMenu {
      overflowKey("^C", sends: "\u{03}")
      overflowKey("^D", sends: "\u{04}")
      overflowKey("^Z", sends: "\u{1A}")
      overflowKey("^L", sends: "\u{0C}")
      overflowKey("^R", sends: "\u{12}")
      overflowKey("^U", sends: "\u{15}")
      overflowKey("^A", sends: "\u{01}")
      overflowKey("^E", sends: "\u{05}")
      overflowKey("^K", sends: "\u{0B}")
      Divider()
      overflowKey("|", sends: "|")
      overflowKey("~", sends: "~")
      overflowKey("/", sends: "/")
      overflowKey("-", sends: "-")
    } label: {
      Text("⋯")
        .font(.system(size: 14, weight: .bold, design: .monospaced))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, minHeight: 32)
        .background(ADEColor.textPrimary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .stroke(ADEColor.border.opacity(0.28), lineWidth: 0.6)
        )
    }
    .buttonStyle(.plain)
  }

  private func overflowKey(_ label: String, sends data: String) -> some View {
    Button(label) {
      controller.sendKeySequence(data)
    }
  }
}

/// Horizontal shake for the key bar when typed input has nowhere to go.
private struct ADEShakeEffect: GeometryEffect {
  var animatableData: CGFloat

  func effectValue(size: CGSize) -> ProjectionTransform {
    ProjectionTransform(CGAffineTransform(translationX: 7 * sin(animatableData * .pi * 3), y: 0))
  }
}

/// Thin animated bar shown while older scrollback pages in.
private struct TerminalHistoryShimmer: View {
  @State private var phase: CGFloat = -1

  var body: some View {
    GeometryReader { proxy in
      Rectangle()
        .fill(
          LinearGradient(
            colors: [.clear, ADEColor.accent.opacity(0.85), .clear],
            startPoint: .leading,
            endPoint: .trailing
          )
        )
        .frame(width: proxy.size.width * 0.45)
        .offset(x: phase * proxy.size.width)
    }
    .frame(height: 2.5)
    .clipped()
    .onAppear {
      phase = -0.45
      withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) {
        phase = 1
      }
    }
  }
}

/// What the screen did with a message from the bar.
enum TerminalMessageSendResult {
  /// The computer has the message (typed, held for the prompt, or queued while
  /// offline). The bar clears the text and shows the notice, if any.
  case sent(String?)
  case queued(String)
  /// Nothing was sent, or it is unknown. The bar keeps the text.
  case kept(String)
}

/// The text of the agent CLI message bar, the send in flight, and the last
/// notice.
@MainActor @Observable
final class TerminalMessageDraft {
  /// Every write counts as an edit, including one that leaves the same words:
  /// a draft cleared and retyped with the same text is still a new draft.
  var text = "" { didSet { editRevision += 1 } }
  var attachments: [WorkChatInputAttachment] = []
  var sending = false
  var notice: String?
  var queueReceipt: String?
  private var editRevision = 0
  private var messageId = UUID().uuidString
  private var messageIdText: String?
  /// The edit this id was minted for. A send whose text was edited afterwards
  /// is a new message, even when it reads the same.
  private var messageIdRevision: Int?

  /// One id for one message: a send of the same text after a lost answer reuses
  /// it, so the computer types the message once. Changed text is a new message,
  /// and so is the same text typed again.
  func clientMessageId(for text: String) -> String {
    if text != messageIdText || editRevision != messageIdRevision {
      messageIdText = text
      messageIdRevision = editRevision
      messageId = UUID().uuidString
    }
    return messageId
  }

  func markSent(notice: String?) {
    // Text typed while the send was in flight stays, even when it reads the
    // same as what was sent.
    if editRevision == messageIdRevision { text = "" }
    messageIdText = nil
    messageIdRevision = nil
    self.notice = notice
  }
}

/// Keep the session's owner fixed even if focus changes during a file upload.
/// The destination registers the remote command scope before the PTY opens.
private struct TerminalAgentTarget: Equatable {
  let sync: SyncService
  let sessionId: String
  let machineKey: String?
  let projectId: String?
  let live: Bool

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.sync === rhs.sync && lhs.sessionId == rhs.sessionId && lhs.machineKey == rhs.machineKey
      && lhs.projectId == rhs.projectId && lhs.live == rhs.live
  }

  @MainActor var ownsRoute: Bool {
    if let remote = sync.routedRemoteMachineChat(sessionId) {
      return remote.machineKey == machineKey && remote.projectId == projectId
    }
    guard machineKey == sync.workspaceMachineKey else { return false }
    if let machineKey, sync.connectionState == .connected, sync.workspaceSocketMachineKey != machineKey {
      return false
    }
    if let projectId { return sync.chatCommandScope(for: sessionId).projectId == projectId }
    return true
  }

  @MainActor func requireLive() throws {
    guard live, ownsRoute, sync.chatHostHasLink(sessionId: sessionId) else {
      throw NSError(domain: "ADE", code: 15, userInfo: [
        NSLocalizedDescriptionKey: "Reconnect to this session’s computer and try again."
      ])
    }
  }

  @MainActor func perform(_ action: String, args: [String: Any] = [:]) async throws -> Any {
    try requireLive()
    let scope = sync.chatCommandScope(for: sessionId)
    return try await sync.sendCommand(
      action: action, args: args.merging(["sessionId": sessionId]) { _, id in id }, disconnectOnTimeout: false,
      targetProjectId: scope.projectId, targetProjectRootPath: scope.rootPath, queueWhenOffline: false
    )
  }
}

/// Only these fields of work.getSession affect terminal controls. A remote
/// roster row can predate a hold or a change of reporting.
private struct TerminalCliStatus: Equatable {
  let running: Bool
  var signIn: TerminalSignInNeed?
  let parent: String?
  var kind: AgentChatSpawnKind?

  init(_ row: TerminalSessionSummary) {
    running = terminalTurnRunning(row)
    signIn = row.signInNeeded
    parent = workOrchestrationParentId(row, summary: nil)
    kind = workSpawnKind(row, summary: nil)
  }
}

private struct TerminalCliLineage: View {
  let target: TerminalAgentTarget
  let session: TerminalSessionSummary
  let parent: String
  let kind: AgentChatSpawnKind
  @Binding var actionError: String?
  let onChange: (AgentChatSpawnKind) -> Void
  @State private var showingTakeover = false
  @State private var changing = false

  var body: some View {
    let sync = target.sync
    let parentBotId = nonEmptyTrimmed(session.parentBotId)
    let title: String? = parentBotId.map {
      workResolveParentScoutDisplay(botId: $0).displayName
    } ?? workParentChatRowId(parent).flatMap { id in
      sync.chatSummaryCache[id]?.title ?? sync.remoteMachineRosterChat(sessionId: id)?.title
    }
    let reporting = kind == .subagent
    let enabled = !changing && target.live && target.ownsRoute
    HStack {
      WorkSubagentLineageBreadcrumb(reporting: reporting, parentTitle: title, parentBotId: parentBotId) {
        sync.openParentChat(of: session, sessionId: session.id, reportingTo: parent)
      }
      if sync.supportsChatRemoteAction("chat.setSpawnKind", sessionId: session.id) {
        Button(reporting ? "Take over" : "Hand back") {
          if reporting { showingTakeover = true }
          else { Task { await setReporting(true) } }
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(!enabled)
        .popover(isPresented: $showingTakeover) {
          WorkSubagentTakeoverBanner(
            subject: "session", parentTitle: title, parentBotId: parentBotId, takeOverEnabled: enabled, keepReportingEnabled: !changing,
            onTakeOver: { await setReporting(false) }, onKeepReporting: { showingTakeover = false }
          )
          .padding(10)
          .frame(idealWidth: 330)
          .presentationCompactAdaptation(.popover)
        }
      }
    }
    .padding(.horizontal, 10)
    .onChange(of: kind) { _, _ in showingTakeover = false }
  }

  private func setReporting(_ reports: Bool) async {
    guard !changing else { return }
    changing = true
    defer { changing = false; showingTakeover = false }
    do {
      try target.requireLive()
      try await target.sync.setWorkSessionReporting(session, reports: reports, expectedParent: parent)
      onChange(reports ? .subagent : .peer)
      ADEHaptics.light()
    } catch {
      actionError = error.localizedDescription
    }
  }
}

/// A held first message belongs to the host. Only release the hold here,
/// never type or resend the prompt from this phone.
private struct TerminalSignInHold: View {
  let target: TerminalAgentTarget
  let need: TerminalSignInNeed
  let provider: String
  let instanceId: String?
  let onReleased: (_ signedIn: Bool) -> Void
  @State private var showingSignIn = false
  @State private var activeTerminalHost: ProviderAccountsHost?
  @State private var wakingCloud = false
  @State private var savedClaudeKey = false
  @State private var releasing = false
  @State private var problem: String?

  private var host: ProviderAccountsHost? {
    guard target.ownsRoute else { return nil }
    return target.sync.accountsHost(ofChat: target.sessionId)
  }

  var body: some View {
    let machine = target.sync.chatMachineName(sessionId: target.sessionId) ?? "this computer"
    let label = workProviderSignInLabel(provider)
    let shortLabel = provider == "codex" ? "Codex" : "Claude"
    let isTerminalProvider = provider == "claude" || provider == "codex"
    let kind = workProviderSignInKind(provider)
    let connected = target.live && target.ownsRoute
    let hostConnected = host?.providerAccountsConnected == true
    let sleepingCloudId = hostConnected ? nil : target.sync.sleepingCloudInstanceId(for: host)
    let supported = target.sync.canInvokeChatRemoteAction("work.releaseSignInHold", sessionId: target.sessionId)
    let native = kind != .settings && host?.supportsProviderAccountsAction(settingsProviderSignInAction(kind)) == true
    let safeInstanceId: String? = {
      guard let raw = instanceId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
      if raw.hasPrefix("claude-pass-") { return nil }
      return raw
    }()
    VStack(alignment: .leading, spacing: 8) {
      Label("Sign in to \(label) on \(machine)", systemImage: "person.crop.circle")
        .font(.subheadline.weight(.semibold))
      if !connected && sleepingCloudId == nil {
        Text("\(machine) is offline. Reconnect to continue.").font(.caption).foregroundStyle(ADEColor.textSecondary)
      } else if connected && !supported {
        Text("Continue on \(machine) to open this session.").font(.caption)
      } else {
        if let problem { Text(problem).font(.caption).foregroundStyle(ADEColor.warningText) }
        if !isTerminalProvider, kind != .settings, sleepingCloudId != nil, problem == nil {
          Text("\(machine) is asleep. \(CloudBalanceWords(AccountCloudStore.shared.account).wakingUses)")
            .font(.caption).foregroundStyle(ADEColor.textSecondary)
        }
        if savedClaudeKey { Text("API key saved. This terminal still needs its \(label) login.").font(.caption) }
        HStack {
          if isTerminalProvider {
            if problem != nil {
              Button("Retry resume") { release(signedIn: true) }
            } else {
              Button(wakingCloud ? "Waking \(Brand.cloudName)…" : "Sign in to \(shortLabel)") {
                if let sleepingCloudId {
                  wakingCloud = true
                  problem = nil
                  Task {
                    let liveHost = await target.sync.claudeAuthHost(instanceId: sleepingCloudId, wake: true)
                    wakingCloud = false
                    if let liveHost {
                      activeTerminalHost = liveHost
                      showingSignIn = true
                    } else {
                      problem = "Couldn’t wake \(Brand.cloudName). Try again."
                    }
                  }
                } else if let host, hostConnected {
                  activeTerminalHost = host
                  showingSignIn = true
                }
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(wakingCloud || (!hostConnected && sleepingCloudId == nil))
            }
          } else {
            if kind != .settings, let sleepingCloudId {
              Button(wakingCloud ? "Waking \(Brand.cloudName)…" : "Wake and sign in") {
                wakingCloud = true
                problem = nil
                Task {
                  let liveHost = await target.sync.claudeAuthHost(instanceId: sleepingCloudId, wake: true)
                  wakingCloud = false
                  if let liveHost, liveHost.supportsProviderAccountsAction(settingsProviderSignInAction(kind)) {
                    activeTerminalHost = liveHost
                    showingSignIn = true
                  } else {
                    problem = liveHost == nil
                      ? "Couldn’t wake \(Brand.cloudName). Try again."
                      : SettingsPageCopy.updateADE(on: machine)
                  }
                }
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(wakingCloud)
            } else if native {
              Button("Sign in") {
                // Held for the sheet: a reconnect must not take its computer away.
                activeTerminalHost = host
                showingSignIn = true
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
            } else {
              Button("Settings") {
                if let url = URL(string: "daex://settings/agents.providers") { DeepLinkRouter.shared.handle(url) }
              }
            }
            Button("I’ve signed in") { release(signedIn: true) }
            Spacer(minLength: 0)
            Button("Open anyway") { release(signedIn: false) }
          }
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(releasing)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard()
    .padding(10)
    .sheet(isPresented: $showingSignIn) {
      if let activeHost = activeTerminalHost ?? host {
        if isTerminalProvider {
          ClaudeTerminalSignInSheet(
            provider: provider,
            host: activeHost,
            machineName: machine,
            instanceId: safeInstanceId,
            onKeySaved: { savedClaudeKey = true }
          ) { _ in
            release(signedIn: true)
          }
        } else {
          ProviderSignInSheet(
            provider: provider, machineName: machine, host: activeHost, instanceId: safeInstanceId,
            expected: nil, readAccount: { nil }, onDone: { release(signedIn: true) }
          )
          .presentationDetents([.large])
        }
      }
    }
  }

  private func release(signedIn: Bool) {
    guard !releasing else { return }
    releasing = true
    problem = nil
    Task {
      defer { releasing = false }
      do {
        let result = try await target.perform(
          "work.releaseSignInHold", args: ["action": signedIn ? "signed-in" : "open-anyway"]
        )
        guard (result as? [String: Any])?["released"] as? Bool == true else {
          problem = "The computer didn’t release this session. Check its status and try again."
          return
        }
        onReleased(signedIn)
      } catch {
        problem = error.localizedDescription
      }
    }
  }
}

private func terminalTurnRunning(_ session: TerminalSessionSummary) -> Bool {
  guard session.awaitingFirstPrompt != true else { return false }
  return ["active", "awaiting-input"].contains(normalizedWorkChatSessionStatus(session: session, summary: nil))
}

/// Only edits, route changes and turn transitions should redraw the input.
/// Streaming PTY output and scrollback updates never enter this comparison.
private struct TerminalMessageBar: View, Equatable {
  let draft: TerminalMessageDraft
  let target: TerminalAgentTarget
  let runtimeLabel: String
  let blocked: Bool
  let focusRequest: Int
  let busy: Bool
  let send: @MainActor (String, [AgentChatFileRef], String) async -> TerminalMessageSendResult
  @SavedSetting("ade.work.cliMessageBar") private var messageBarOn = true
  @FocusState private var focused: Bool
  @State private var picker: WorkComposerPicker?
  @State private var interrupting = false
  @State private var folded = false

  nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.draft === rhs.draft && lhs.target == rhs.target && lhs.runtimeLabel == rhs.runtimeLabel
      && lhs.blocked == rhs.blocked && lhs.focusRequest == rhs.focusRequest && lhs.busy == rhs.busy
  }

  private var canSend: Bool {
    workChatInputCanSend(
      text: draft.text, attachments: draft.attachments,
      baseEnabled: !blocked && !draft.sending && !interrupting, canUploadAttachments: target.live
    )
  }

  var body: some View {
    @Bindable var draft = draft
    VStack(spacing: 6) {
      if let receipt = draft.queueReceipt {
        HStack(spacing: 8) {
          Label(receipt, systemImage: "clock")
            .lineLimit(2)
          Spacer(minLength: 0)
          Button("Dismiss receipt", systemImage: "xmark") { draft.queueReceipt = nil }
            .labelStyle(.iconOnly)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 14)
        .frame(minHeight: 34)
        .workChatGlass(in: Capsule())
        .accessibilityIdentifier("Work.Terminal.QueueReceipt")
      }
      if let notice = draft.notice {
        HStack {
          Text(notice).font(.caption.weight(.medium)).lineLimit(3)
          Spacer()
          Button("Dismiss", systemImage: "xmark") { draft.notice = nil }
            .labelStyle(.iconOnly)
        }
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 8)
      }
      ADEGlassComposerCard(
        collapsed: folded,
        onFold: { intent in
          folded = intent == .collapse
          focused = !folded
        },
        accessory: {
          if !draft.attachments.isEmpty {
            WorkChatInputAttachmentTray(
              attachments: $draft.attachments, compact: folded,
              onExpand: { folded = false }, chatSessionId: target.sessionId
            )
            .disabled(draft.sending)
          }
        },
        field: {
          TextField(readsFreePrompt ? "Message \(providerLabel(runtimeLabel))…" : "Type into CLI now…", text: $draft.text, axis: .vertical)
            .lineLimit(1...(folded ? 1 : 5))
            .font(.body)
            .foregroundStyle(ADEColor.textPrimary)
            .focused($focused)
            .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .accessibilityIdentifier("Work.Terminal.MessageField")
        },
        menu: { attachmentsMenu },
        controls: {
          Button { messageBarOn = false } label: {
            Label("Terminal", systemImage: "keyboard")
              .font(.caption.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(minHeight: 34)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Hide message bar and type in terminal")
          .accessibilityIdentifier("Work.Terminal.RawKeyboard")
        },
        trailing: { sendControls }
      )
    }
    .padding(.horizontal, 12)
    .padding(.bottom, workChatComposerBottomGap)
    .frame(maxWidth: workChatBodyWidth)
    .adeReplayMasked()
    .workChatAttachmentPicker(
      isPresented: $picker.isPresenting(.photos), attachments: $draft.attachments, onDismiss: { folded = false }
    )
    .workChatFileAttachmentPickers(
      presentedPicker: $picker, attachments: $draft.attachments, onDismiss: { folded = false }
    )
    .onAppear { if !blocked && focusRequest > 0 { focused = true } }
    .onChange(of: focusRequest) { _, _ in focused = !blocked }
    .onChange(of: blocked) { _, hidden in if hidden { focused = false } }
    .onChange(of: focused) { _, value in if value { folded = false } }
    .task(id: draft.queueReceipt) {
      // The host acknowledges a hold, but doesn't publish a queue count.
      // Keep this a receipt, never a stale claim that a message still waits.
      guard draft.queueReceipt != nil else { return }
      do { try await Task.sleep(for: .seconds(6)) } catch { return }
      draft.queueReceipt = nil
    }
  }

  private var attachmentsMenu: some View {
    ADEMenu {
      Button("Photos", systemImage: "photo") { picker = .photos }
      Button("Files", systemImage: "folder") { picker = .files }
    } label: {
      Image(systemName: "plus")
        .font(.system(size: 17, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 34, height: 34)
        .background(ADEColor.textPrimary.opacity(0.08), in: Circle())
    }
    .disabled(draft.sending || draft.attachments.count >= workChatInputAttachmentLimit)
    .accessibilityLabel("Attach photos or files")
    .accessibilityIdentifier("Work.Terminal.Attach")
  }

  // Match agentCliReadsFreePrompt on the host. Other CLIs take a line immediately.
  private var readsFreePrompt: Bool {
    ["claude", "codex", "cursor", "droid", "opencode", "pi", "muse"].contains(providerFamilyKey(runtimeLabel))
  }

  @ViewBuilder
  private var sendControls: some View {
    if busy {
      WorkComposerStopButton(
        interruptInFlight: interrupting, title: interrupting ? "Interrupting turn" : "Stop turn",
        interrupt: interrupt
      )
      .disabled(!target.live || draft.sending)
      .accessibilityIdentifier("Work.Terminal.Stop")
    }
    if busy && readsFreePrompt && (canSend || draft.sending) {
      ADEMenu {
        Button("Queue for next turn", systemImage: "text.badge.plus") { Task { await submit(steer: false) } }
        Button("Steer now", systemImage: "arrow.turn.up.right") { Task { await submit(steer: true) } }
          .disabled(!target.live)
      } label: {
        ADEComposerSendLabel(enabled: canSend, sending: draft.sending)
      }
      .disabled(!canSend)
      .accessibilityLabel("Queue or steer")
      .accessibilityIdentifier("Work.Terminal.MessageSend")
    } else if !busy || !readsFreePrompt {
      ADEComposerSendButton(enabled: canSend, sending: draft.sending, minimumTapTargetSize: 34, diameter: 34) {
        Task { await submit(steer: false) }
      }
      .accessibilityIdentifier("Work.Terminal.MessageSend")
    }
  }

  private func interrupt() async {
    guard !interrupting else { return }
    interrupting = true
    defer { interrupting = false }
    do {
      try target.requireLive()
      try await target.sync.interruptChatSession(sessionId: target.sessionId)
      draft.notice = nil
      draft.queueReceipt = nil
    } catch {
      if target.live && target.ownsRoute {
        CrashReporting.capture(error, context: ["area": "cli.interrupt"], withText: false)
      }
      draft.notice = error.localizedDescription
    }
  }

  private func submit(steer: Bool) async {
    guard canSend else { return }
    let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    // Capture the revision before staging. Edits made while uploading belong
    // to the next message, even when the text happens to be identical.
    let attachmentKey = draft.attachments.map { $0.cacheToken.uuidString }.joined(separator: ",")
    let id = draft.clientMessageId(for: attachmentKey + "\n" + text)
    draft.sending = true
    defer { draft.sending = false }
    do {
      let attachments = draft.attachments
      if !attachments.isEmpty { try target.requireLive() }
      let scope = target.sync.chatCommandScope(for: target.sessionId)
      let refs = try await workChatSaveInputAttachments(
        attachments, syncService: target.sync, chatSessionId: target.sessionId,
        targetProjectId: scope.projectId, targetProjectRootPath: scope.rootPath
      )
      // Reuse staged paths on retry after an uncertain delivery.
      for (attachment, ref) in zip(attachments, refs) {
        if let index = draft.attachments.firstIndex(where: { $0.cacheToken == attachment.cacheToken }) {
          draft.attachments[index].hostRef = ref
        }
      }
      let message = text.isEmpty && !refs.isEmpty ? "Please review the attached files." : text
      guard target.ownsRoute else {
        draft.notice = "Switch back to this session’s computer to send."
        return
      }
      let result: TerminalMessageSendResult
      if steer {
        try target.requireLive()
        switch try await target.sync.steerChatSession(sessionId: target.sessionId, text: message, attachments: refs.isEmpty ? nil : refs) {
        case .sent: result = .sent(nil)
        case .queued, .heldByServer: result = .queued("Queued for the next turn")
        case .dropped: result = .kept("The queue is full. Try again when the turn ends.")
        }
      } else {
        result = await send(message, refs, id)
      }
      switch result {
      case .kept(let notice):
        draft.notice = notice
        return
      case .queued(let receipt):
        draft.queueReceipt = receipt
        draft.markSent(notice: nil)
      case .sent(let notice):
        draft.queueReceipt = nil
        draft.markSent(notice: notice)
      }
      let sent = Set(attachments.map(\.cacheToken))
      draft.attachments.removeAll { sent.contains($0.cacheToken) }
    } catch {
      if target.live && target.ownsRoute {
        CrashReporting.capture(error, context: ["area": "cli.submit"], withText: false)
      }
      draft.notice = error.localizedDescription
    }
  }
}

/// CLIs have no transcript subscription. Ask the owning computer for its
/// current cards while this screen is visible, independently of PTY traffic.
private struct TerminalCliInputs: View {
  let target: TerminalAgentTarget
  let openChildSession: @MainActor (String) -> Void
  let provider: String
  let active: Bool
  let height: CGFloat
  let inputHeight: CGFloat
  @Binding var liveStatus: TerminalCliStatus?
  @Binding var actionError: String?
  #if DEBUG
  @Environment(\.cliPreview) private var cliPreview
  #endif
  @Binding var pending: [WorkPendingInputItem]
  @State private var strip = WorkPendingStripState()
  @State private var answering = false
  @State private var answerRevision = 0
  @State private var problem: String?
  @State private var drafts = WorkPendingDrafts()

  private var sections: WorkPendingSections { WorkPendingSections(pending, identity: \.id) }

  private func occurrence(_ id: String) -> String { target.sessionId + ":" + id }

  var body: some View {
    VStack(spacing: 0) {
      if !pending.isEmpty {
        let connected = target.live && target.ownsRoute
        if let notice = connected ? problem : "Reconnect to answer." {
          Text(notice).font(.caption).foregroundStyle(ADEColor.warningText)
        }
        WorkPendingInputStrip(
          pendingInputs: pending, pendingStrip: $strip, pendingDrafts: drafts,
          identity: \.id, occurrence: { occurrence($0) },
          sessionId: target.sessionId, provider: providerFamilyKey(provider),
          busy: answering || !connected,
          maxHeight: workPendingCardBudget(
            pending, identity: \.id, strip: strip, height: height, composerHeight: inputHeight,
            bottomGap: 0, hasPillRow: false
          ).cardMaxHeight,
          machineName: target.sync.chatMachineName(sessionId: target.sessionId), errorMessage: problem,
          respond: respondToStrip,
          agentCardAnswerHandler: { id in { decision, answers, text in
            _ = await answer(id, decision, answers, text)
          } },
          applePlanRefreshHandler: { id in { plan in await refreshPlan(id, plan) } },
          cardCloseHandler: { id in { await answer(id, .cancel) } },
          openChildSession: openChildSession, canAct: connected,
          catalogMachine: target.sync.remoteChatConnection(for: target.sessionId).map { .host($0) } ?? .automatic
        )
        .padding(.horizontal, 12)
        .frame(maxWidth: workChatBodyWidth)
        .adeReplayMasked()
      }
    }
    .onChange(of: sections, initial: true) { _, queue in
      strip = strip.resolved(for: queue)
    }
    .onChange(of: strip.selected) { _, _ in problem = nil }
    .task(id: active && target.live && target.ownsRoute ? target : nil) {
      #if DEBUG
      if let cliPreview {
        pending = cliPreview.requests
        return
      }
      #endif
      guard active, target.live, target.ownsRoute else { return }
      await watch()
    }
  }

  private func watch() async {
    // Keep the last good snapshot across disconnects. Report a bad response
    // only once per subscription and never include terminal or card text.
    var reported = Set<String>()
    @MainActor func read<T>(_ action: String, decode: (Any) throws -> T) async -> T? {
      do {
        let raw = try await target.perform(action)
        return try decode(raw)
      } catch {
        if !Task.isCancelled, target.live, target.ownsRoute, reported.insert(action).inserted {
          CrashReporting.capture(error, context: ["area": "cli." + action], withText: false)
        }
        return nil
      }
    }
    while !Task.isCancelled {
      let revision = answerRevision
      if !answering, target.sync.canInvokeChatRemoteAction("chat.listPendingInputs", sessionId: target.sessionId),
         let response = await read("chat.listPendingInputs", decode: { $0 }),
         let requests = (response as? [String: Any])?["requests"] as? [[String: Any]],
         !Task.isCancelled, !answering, revision == answerRevision {
        let next = cliCards(requests)
        if pending != next {
          pending = next
          drafts.retain(next.map { occurrence($0.itemId) })
        }
      }
      // A remote roster row is a launch snapshot. A live session read is
      // also needed when a turn starts from the raw terminal or another device.
      let previous = liveStatus
      if !Task.isCancelled, target.sync.canInvokeChatRemoteAction("work.getSession", sessionId: target.sessionId),
         let row = await read("work.getSession", decode: { try target.sync.decode($0, as: TerminalSessionSummary.self) }),
         row.id == target.sessionId, !Task.isCancelled, liveStatus == previous {
        let status = TerminalCliStatus(row)
        if previous != status { liveStatus = status }
      }
      let interval = target.sync.prefersReducedSyncLoad ? 6 : 3
      do { try await Task.sleep(for: .seconds(interval)) } catch { return }
    }
  }

  /// Feed the same request envelope through the chat fold, preserving
  /// providerMetadata. The fold splits cliCard, child waits and launch sign-in
  /// into session cards before the generic question fallback can see them.
  /// The synthetic cli-prompt is the provider's own interactive PTY menu.
  private func cliCards(_ requests: [[String: Any]]) -> [WorkPendingInputItem] {
    let envelopes = requests.enumerated().compactMap { index, request -> WorkChatEnvelope? in
      guard let id = (request["itemId"] ?? request["requestId"]) as? String, id != "cli-prompt",
            let data = try? JSONSerialization.data(withJSONObject: ["request": request], options: .sortedKeys),
            let detail = String(data: data, encoding: .utf8) else { return nil }
      let description = request["description"] as? String ?? request["title"] as? String ?? ""
      return WorkChatEnvelope(
        sessionId: target.sessionId, timestamp: "", sequence: index + 1,
        event: .approvalRequest(description: description, detail: detail, itemId: id, turnId: nil)
      )
    }
    return derivePendingWorkInputs(from: envelopes)
  }

  @discardableResult
  private func answer(
    _ id: String, _ decision: AgentChatApprovalDecision,
    _ answers: [String: AgentChatInputAnswerValue]? = nil, _ text: String? = nil
  ) async -> Bool {
    guard !answering, pending.contains(where: { $0.itemId == id }) else { return false }
    answering = true
    problem = nil
    defer { answering = false }
    do {
      try target.requireLive()
      let filtered = answers.map(workFilteredQuestionAnswersForSubmit)
      try await target.sync.respondToCliInput(AgentChatRespondToInputRequest(
        sessionId: target.sessionId, itemId: id, decision: decision,
        answers: filtered?.isEmpty == true ? nil : filtered, responseText: text, planAction: nil
      ))
      answerRevision += 1
      drafts.remove(occurrence(id))
      pending.removeAll { $0.itemId == id }
      return true
    } catch {
      if target.live && target.ownsRoute {
        CrashReporting.capture(error, context: ["area": "cli.answer"], withText: false)
      }
      problem = error.localizedDescription
      return false
    }
  }

  private func respondToStrip(_ id: String, _ response: WorkPendingInputStrip.Response) async -> Bool {
    switch response {
    case .approval(let decision, let feedback): return await answer(id, decision, nil, feedback)
    case .permission(let decision): return await answer(id, decision)
    case .option(let questionId, let value, let text):
      return await answer(id, .accept, [questionId: .string(value)], text)
    case .answers(let answers, let text): return await answer(id, .accept, answers, text)
    case .decline: return await answer(id, .decline)
    }
  }

  private func refreshPlan(_ id: String, _ plan: WorkApplePlanCardModel) async -> Bool {
    guard await answer(id, .decline) else { return false }
    do {
      try target.requireLive()
      let delivery = try await target.sync.steerChatSession(
        sessionId: target.sessionId, text: WorkApplePlanWords.refreshRequest(plan)
      )
      if case .dropped = delivery {
        actionError = "The queue is full. Ask for the options again after this turn."
        return false
      }
      return true
    } catch {
      if target.live && target.ownsRoute {
        CrashReporting.capture(error, context: ["area": "cli.refresh_plan"], withText: false)
      }
      actionError = error.localizedDescription
      return false
    }
  }
}

/// The chat dock outside SwiftTerm layout. No transcript or terminal buffer enters an ad request.
struct TerminalCliSponsoredOverlay: View {
  let instanceId: String?
  let sessionId: String
  @ObservedObject var controller: TerminalSessionController
  var hasPendingInputs = false
  @StateObject private var slot = WorkSponsoredSlotModel()
  @State private var reportedTurnId: String?

  var body: some View {
    let turn = controller.cliTurn
    let waiting = hasPendingInputs || (turn?.active == false && turn?.endedAt == nil)
    VStack(spacing: 0) {
      if !waiting, let instanceId, let finished = turn?.finished {
        // The shared reply slot owns the one-time consent question and notice.
        WorkSponsoredReplySlot(instanceId: instanceId, sessionId: sessionId, turn: finished, cli: true, slot: slot, dockAvailable: true)
      }
      WorkSponsoredDockSlot(
        instanceId: instanceId, sessionId: sessionId, turnActive: turn?.active == true,
        waitingOnPerson: waiting,
        turn: turn?.finished, slot: slot, chatTitle: "Interactive CLI", sentTurn: turn?.sent, cli: true
      )
    }
    .padding(.horizontal, 8)
    .padding(.top, 4)
    .background(WorkSponsoredViewerBeacon(
      instanceId: instanceId, slot: slot, chatId: sessionId, sentTurn: turn?.sent, dockAvailable: true, cli: true
    ).allowsHitTesting(false))
    .onReceive(controller.$cliTurn) { event in
      guard let event, event.submit || (event.turnId == sessionId && Date().timeIntervalSince(event.start) < 30),
            event.turnId != reportedTurnId, CloudSponsoredStore.shared.appActive else { return }
      reportedTurnId = event.turnId
      CloudSponsoredStore.shared.noteUserActive()
      if let instanceId {
        cloudNoteMessageSent(instanceId: instanceId, sessionId: sessionId, messageId: event.turnId, cli: true)
      }
    }
  }
}
