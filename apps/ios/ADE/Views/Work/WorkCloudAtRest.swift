import SwiftUI
import UIKit

// Work rows of an ADE Cloud lane whose computer is not awake: the saved
// copy of a CLI or shell session (read-only), and a chat move from a
// computer that sleeps or was deleted. Only a send or an explicit wake
// starts a resting computer.

// MARK: - Saved CLI and shell copies

/// Saved terminal output stays read-only. A CLI takes queued messages on
/// wake or restoration. Only a sleeping computer can wake a shell.
struct CloudSessionCopyScreen: View {
  let row: CloudSessionRow
  /// The fleet key of the session's computer, for the wake.
  let fleetKey: String?
  var resolveLiveSession: (() -> TerminalSessionSummary?)? = nil
  var onOpenLiveSession: ((TerminalSessionSummary) -> Void)? = nil
  @State private var closed = false
  @State private var editDrafts: [String: String] = [:]
  @State private var cancellingID: String?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @State private var copy: CloudAtRestStore.Read<CloudSessionCopy>?
  @State private var waking = false
  @State private var wakeError: String?
  @State private var draft = ""
  private struct PendingPrompt {
    let id = "ios-" + UUID().uuidString.lowercased()
    let text: String
  }
  @State private var pending: [PendingPrompt] = []
  @State private var sending = false
  @State private var sendError: String?
  #if DEBUG
  /// Fixture screens show this copy and read nothing.
  var fixtureCopy: CloudSessionCopy?
  #endif

  /// The session's computer was deleted: it can't wake. A message continues a CLI.
  private var computerDeleted: Bool {
    if let fleetKey, case .deleted? = cloudLaneState(fleetKey: fleetKey, sync: syncService, store: cloudStore) { return true }
    return false
  }

  private var acceptsMessages: Bool { !row.isShell }

  /// Why a message can't make the new computer now (the chat line's sentence); nil when it can.
  private var newComputerProblem: String? {
    computerDeleted && acceptsMessages ? cloudLaneNewComputerProblem(fleetKey: fleetKey, sync: syncService, store: cloudStore) : nil
  }

  private var movingQueuedCount: Int {
    cloudStore.movingMessageCount(machineKey: row.machineKey, chatId: row.sessionId)
  }

  // Stay on the copy while a send is unresolved or the person is editing.
  // The roster can become reachable before the queue response comes back.
  private var liveSession: TerminalSessionSummary? {
    #if DEBUG
    if fixtureCopy != nil { return nil }
    #endif
    guard acceptsMessages, !closed, !sending, pending.isEmpty, cancellingID == nil, editDrafts.isEmpty, nonEmptyTrimmed(draft) == nil,
          scenePhase == .active, cloudLaneState(fleetKey: fleetKey, sync: syncService, store: cloudStore) == .awake
    else { return nil }
    return resolveLiveSession?()
  }

  var body: some View {
    NavigationStack {
      content
        .background(Color.black.ignoresSafeArea())
        .navigationTitle(nonEmptyTrimmed(row.title) ?? (row.isShell ? "Shell" : "CLI session"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Done") { closed = true; dismiss() }
          }
          if acceptsMessages {
            ToolbarItem(placement: .topBarTrailing) {
              CloudLaneHeaderStateButton(fleetKey: fleetKey, inToolbar: true, inTerminal: true, chatId: row.sessionId)
            }
          }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
          if row.isShell { header }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { footer }
    }
    .preferredColorScheme(.dark)
    .onChange(of: liveSession?.id, initial: true) {
      guard let session = liveSession else { return }
      closed = true
      onOpenLiveSession?(session)
    }
    .task(id: row.id) {
      if case .loaded(let snapshot) = copy, snapshot.session.id == row.id { return }
      copy = nil
      await load()
    }
    // While a message waits for the new computer, follow it (the app in front only).
    .task(id: "\(acceptsMessages)|\(movingQueuedCount)|\(scenePhase == .active)") {
      guard acceptsMessages, scenePhase == .active else { return }
      #if DEBUG
      if fixtureCopy != nil { return }
      #endif
      let sync = syncService
      await AccountCloudStore.shared.followQueue(machineKey: row.machineKey, chatId: row.sessionId, using: sync) {
        // The CLI continues on a new computer: its live row comes with the next read.
        sync.refreshCloudServerIfStale(force: true)
        await sync.cloudServerReadTask?.value
        // A send wakes through the account. Reconnect to a confirmed
        // awake machine without asking for a second wake.
        guard !closed, let fleetKey, sync.cloudServerInstance(fleetKey: fleetKey)?.isAwake == true else { return }
        if fleetKey == sync.workspaceMachineKey {
          await sync.dialWorkspaceLinkForPerson()
        } else if sync.machineFleet?.hasLink(fleetKey) == false {
          _ = await sync.machineFleet?.connect(machineKey: fleetKey, timeout: .seconds(20), wake: false)
        }
      }
    }
    .adeInspectable("Work.CloudSessionCopy")
  }

  private var header: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "moon.zzz")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 18)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text("Saved copy")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(headerDetail)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .workChatGlass(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .accessibilityElement(children: .combine)
  }

  private var headerDetail: String {
    let saved = Date(timeIntervalSince1970: row.updatedAt / 1000).formatted(.relative(presentation: .named))
    if computerDeleted {
      return "Saved \(saved). A shell can't continue on a new computer."
    }
    return "Saved \(saved). Wake the computer to use this shell."
  }

  @ViewBuilder
  private var content: some View {
    switch copy {
    case nil:
      ProgressView("Loading the saved copy…")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    case .missing?:
      ADEEmptyStateView(
        symbol: "terminal",
        title: "No saved copy",
        message: "\(Brand.cloudName) has no copy of this session. Wake the lane's computer to open it."
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    case .failed(let message)?:
      ADEEmptyStateView(symbol: "exclamationmark.triangle", title: "Couldn't load the copy", message: message) {
        Button("Try again") { Task { await load() } }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    case .loaded(let snapshot)?:
      SavedSwiftTermView(text: snapshot.text, format: snapshot.format)
        .id(snapshot.text)
        .id(snapshot.format)
        .id(row.sessionId)
        .padding(.horizontal, 8)
        .clipped()
    }
  }

  @ViewBuilder
  private var footer: some View {
    if acceptsMessages {
      composer
    } else if !computerDeleted {
      wakeFooter
    }
  }

  private var queuedPrompts: [CloudChatQueuedMessage] {
    cloudStore.visibleMessages(machineKey: row.machineKey, chatId: row.sessionId)
      .filter { $0.state == "queued" || $0.state == "sending" }
  }

  private func putBack(_ text: String) {
    draft = nonEmptyTrimmed(draft).map { "\($0)\n\(text)" } ?? text
  }

  private func cancelPrompt(_ id: String, replacement: String? = nil) async {
    guard cancellingID == nil else { return }
    #if DEBUG
    if fixtureCopy != nil { return }
    #endif
    cancellingID = id
    defer { cancellingID = nil }
    if let failure = await cloudStore.cancelQueued(machineKey: row.machineKey, chatId: row.sessionId, messageId: id, using: syncService) {
      sendError = failure
      await cloudStore.reconcile(machineKey: row.machineKey, chatId: row.sessionId, using: syncService)
      if let edit = editDrafts.removeValue(forKey: id) { putBack(edit) }
      return
    }
    editDrafts[id] = nil
    if let replacement {
      // Use the same ordered, retryable send path as a new prompt.
      pending.append(PendingPrompt(text: replacement))
      await flush()
    }
  }

  @ViewBuilder
  private var queuedStrip: some View {
    let messages = queuedPrompts
    if !messages.isEmpty {
      let strip = WorkQueuedSteerStrip(
        steers: messages.map { message in
          WorkPendingSteerModel(id: message.messageId, text: message.text ?? "", turnId: nil,
                                timestamp: message.createdAt.map { Date(timeIntervalSince1970: $0 / 1000).ISO8601Format() } ?? "")
        },
        drafts: $editDrafts,
        busy: cancellingID != nil,
        isLive: true,
        capability: WorkActiveSendCapability(modes: [.queue], agentLabel: "CLI", interruptContinues: false),
        turnActive: true,
        onCancel: { await cancelPrompt($0) },
        onSaveEdit: { await cancelPrompt($0, replacement: $1) },
        onDispatchInline: nil,
        onDispatchInterrupt: nil,
        cloudSendingIDs: Set(messages.filter { $0.state == "sending" }.map(\.messageId))
      )
      ViewThatFits(in: .vertical) {
        strip.fixedSize(horizontal: false, vertical: true)
        ScrollView { strip }.defaultScrollAnchor(.bottom)
      }
      .frame(maxHeight: 200)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.horizontal, 12)
    }
  }

  /// The CLI’s queued messages and the next message to send on wake or restoration.
  private var composer: some View {
    VStack(spacing: 0) {
      CloudQueuedMessagesView(accountMachineKey: row.machineKey, chatId: row.sessionId, onPutBack: putBack)
      queuedStrip
        .onChange(of: queuedPrompts.filter { $0.state == "queued" }.map(\.messageId)) { _, ids in
          // Another client or the computer can take the row mid-edit.
          for (id, text) in editDrafts where id != cancellingID && !ids.contains(id) {
            editDrafts[id] = nil
            putBack(text)
            sendError = "The queued message changed. Your edit is in the composer."
          }
        }
      if let sendError = newComputerProblem ?? sendError {
        Text(sendError)
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 18)
          .padding(.top, 6)
      }
      if !sending, let first = pending.first {
        HStack {
          Text(first.text).lineLimit(1)
          Spacer()
          Button("Retry") { Task { await flush() } }
          Button("Put back") {
            draft = (pending.map(\.text) + [draft]).joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
            pending.removeAll()
            sendError = nil
          }
        }
        .font(.caption)
        .padding(.horizontal, 18)
      }
      HStack(alignment: .bottom, spacing: 8) {
        TextField("Message the CLI…", text: $draft, axis: .vertical)
          .lineLimit(1...5)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
          .padding(.horizontal, 12)
          .padding(.vertical, 9)
          .adeInspectable("Work.CloudSessionCopy.Composer")
        Button {
          guard let text = nonEmptyTrimmed(draft) else { return }
          pending.append(PendingPrompt(text: text))
          draft = ""
          Task { await flush() }
        } label: {
          Group {
            if sending && !canSend {
              ProgressView().controlSize(.small).tint(.white)
            } else {
              Image(systemName: "arrow.up").font(.system(size: 15, weight: .bold))
            }
          }
          .frame(width: 34, height: 34)
          .background(Circle().fill(canSend ? ADEColor.accent : ADEColor.textMuted.opacity(0.35)))
          .foregroundStyle(.white)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("Send")
        .padding(.trailing, 6)
        .padding(.bottom, 5)
      }
      .workChatGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
    }
  }

  private var canSend: Bool {
    newComputerProblem == nil && nonEmptyTrimmed(draft) != nil
  }

  /// Serialize rapid submits without disabling the next draft. A retry
  /// keeps each prompt's id, including after an ambiguous network failure.
  private func flush() async {
    guard !sending else { return }
    #if DEBUG
    if fixtureCopy != nil { return }
    #endif
    sending = true
    sendError = nil
    defer { sending = false }
    while let first = pending.first {
      switch await cloudStore.queueSend(
        machineKey: row.machineKey, chatId: row.sessionId, messageId: first.id, text: first.text, using: syncService
      ) {
      case .queued:
        pending.removeFirst()
        ADEHaptics.success()
      case .routeMissing, .botComputerGone:
        sendError = "\(Brand.cloudName) can't continue this CLI yet. Continue it from \(Brand.name) on a computer."
        return
      case .refused(let message), .failed(let message):
        sendError = message
        ADEHaptics.error()
        return
      }
    }
  }

  private var wakeFooter: some View {
    let instance = syncService.cloudServerInstance(fleetKey: fleetKey)
    let onMac = instance?.isMac == true
    return VStack(spacing: 6) {
      let signedOut = instance?.signedOut == true
      if let blocked = instance?.unavailable ?? (instance?.macDriveLost == true ? CloudMacWords.sentence(instance?.mac) : signedOut ? CloudMacWords.signedOutSentence : nil) {
        Text(blocked)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let wakeError {
        Text(wakeError)
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
      Button {
        Task { await wake() }
      } label: {
        HStack(spacing: 6) {
          if waking { ProgressView().controlSize(.small).tint(.white) }
          Text(signedOut ? (waking ? "Signing in…" : CloudMacWords.signInLabel) : instance?.macStopping == true ? "Stopping the Mac…" : waking ? (onMac ? "Starting…" : "Waking…") : (onMac ? "Start the Mac" : "Wake now"))
        }
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(waking || fleetKey == nil || instance?.unavailable != nil || instance?.macStopping == true || instance?.macDriveLost == true)
      .adeInspectable("Work.CloudSessionCopy.Wake")
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .background(ADEColor.pageBackground.opacity(0.96))
  }

  private func load() async {
    #if DEBUG
    if let fixtureCopy {
      copy = .loaded(fixtureCopy)
      return
    }
    #endif
    guard let client = await syncService.cloudServerClient() else {
      guard !Task.isCancelled else { return }
      copy = .failed("Sign in to \(Brand.name) to read this copy.")
      return
    }
    do {
      let snapshot = try await client.sessionCopy(machineKey: row.machineKey, sessionId: row.sessionId)
      guard !Task.isCancelled else { return }
      copy = .loaded(snapshot)
    } catch CloudServerClient.Failure.noAccess {
      guard !Task.isCancelled else { return }
      copy = .missing
    } catch {
      guard !Task.isCancelled else { return }
      copy = .failed(cloudServerFailureMessage(error))
    }
  }

  /// A doing action: wakes the computer, then the live row takes this one's place.
  private func wake() async {
    guard let fleetKey, !waking else { return }
    waking = true
    wakeError = nil
    if let box = syncService.cloudServerInstance(fleetKey: fleetKey), box.signedOut, await !signInCloudComputerAgain(box, sync: syncService) {
      waking = false
      return
    }
    let up = await syncService.wakeCloudComputer(fleetKey: fleetKey, reason: .userButton, timeout: .seconds(150))
    waking = false
    if up {
      ADEHaptics.success()
      dismiss()
    } else {
      wakeError = syncService.cloudWakeFailure(fleetKey: fleetKey) ?? "The lane's computer didn't come up. Try again."
    }
  }
}

// MARK: - Moving a chat whose computer is not awake

/// A chat on an ADE Cloud computer that sleeps or was deleted, for Hand off
/// › Another machine.
struct WorkCloudRestingMoveTarget: Identifiable, Equatable {
  var id: String { sessionId }
  let sessionId: String
  let title: String
  let fleetKey: String
  /// The computer was deleted: the next message forks the chat on a new one.
  let deleted: Bool
}

/// The ADE Cloud computer a Work row's chat lives on, when it is not awake.
@MainActor
func workCloudRestingMoveTarget(session: TerminalSessionSummary, title: String, sync: SyncService) -> WorkCloudRestingMoveTarget? {
  guard isChatSession(session),
        let fleetKey = workParseRemoteLaneId(session.laneId)?.machineKey,
        sync.isCloudFleetKey(fleetKey) else { return nil }
  switch cloudLaneState(fleetKey: fleetKey, sync: sync, store: AccountCloudStore.shared) {
  case .asleep?, .wakeFailed?:
    // The server refuses a move on this computer (a DAEX Cloud Mac): no Hand off › Another machine.
    if sync.cloudServerInstance(fleetKey: fleetKey)?.allows("move") == false { return nil }
    return WorkCloudRestingMoveTarget(sessionId: session.id, title: title, fleetKey: fleetKey, deleted: false)
  case .deleted?:
    return WorkCloudRestingMoveTarget(sessionId: session.id, title: title, fleetKey: fleetKey, deleted: true)
  case .awake?, .waking?, .refused?, .signedOut?, nil:
    return nil
  }
}

/// Hand off › Another machine for a chat whose computer is not awake. A
/// move needs the chat's own computer, so an asleep one wakes first (a
/// doing action), then the usual move sheet opens. A deleted computer can't
/// pack the chat: the next message continues it on a new computer, with its
/// whole history.
struct WorkCloudRestingMoveSheet: View {
  let target: WorkCloudRestingMoveTarget
  /// The computer is up: open the usual move sheet.
  let onAwake: () -> Void
  /// Open the chat to write the message that continues it.
  let onOpenChat: () -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  /// The cloud account, for its unit.
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @State private var waking = false
  @State private var error: String?

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .top, spacing: 12) {
          Image(systemName: target.deleted ? "icloud.slash" : "moon.zzz")
            .font(.system(size: 20, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 28)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            Text(target.deleted ? "This chat's computer was deleted" : "This chat's computer is asleep")
              .font(.headline)
              .foregroundStyle(ADEColor.textPrimary)
            Text(target.deleted
              ? "A deleted computer can't pack the chat for a move. Send a message instead: \(Brand.cloudName) continues the chat on a new computer, with its whole history."
              : "To move the chat, its computer packs it first. \(CloudBalanceWords(cloudStore.account).wakingUses)")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        if let error {
          Text(error)
            .font(.footnote)
            .foregroundStyle(ADEColor.danger)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        if target.deleted {
          Button {
            dismiss()
            onOpenChat()
          } label: {
            Text("Write a message").frame(maxWidth: .infinity)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .adeInspectable("Work.CloudMove.OpenChat")
        } else {
          Button {
            Task { await wakeThenMove() }
          } label: {
            HStack(spacing: 6) {
              if waking { ProgressView().controlSize(.small).tint(.white) }
              Text(waking ? "Waking the computer…" : "Wake and move")
            }
            .frame(maxWidth: .infinity)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .disabled(waking)
          .adeInspectable("Work.CloudMove.Wake")
        }
      }
      .padding(20)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Move to another machine")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium])
    .interactiveDismissDisabled(waking)
  }

  private func wakeThenMove() async {
    waking = true
    error = nil
    let up = await syncService.wakeCloudComputer(fleetKey: target.fleetKey, reason: .userButton, timeout: .seconds(150))
    waking = false
    guard up else {
      error = syncService.cloudWakeFailure(fleetKey: target.fleetKey) ?? "The computer didn't come up. Try again."
      return
    }
    dismiss()
    onAwake()
  }
}
