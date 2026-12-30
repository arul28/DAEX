import SwiftUI

// The way back into a chat on paid OpenCode Zen or Go whose key does not work
// any more: an old OpenCode sign-in, a removed key, or a key OpenCode refused
// (desktop `OpenCodeKeyRecovery.tsx`).
//
// One quiet card above the prompt box, so the transcript and the typed text
// stay. Its button opens the account's OpenCode keys that can run this chat's
// exact model on its computer. The person picks one, reads who pays, and
// confirms. Nothing is picked, retried or sent for them.

// MARK: - State

/// Why the chat asks. `rejected` does not stop Send: the person may know better.
enum WorkOpenCodeKeyNeed: Equatable {
  case reconnect, fork, rejected

  var blocksSend: Bool { self != .rejected }

  /// Only the chat's own computer says that a chat needs this. An older one says nothing.
  init?(_ recovery: AgentChatOpenCodeRecovery?, refused: Bool) {
    switch recovery?.state ?? "" {
    case "reconnect": self = .reconnect
    case "fork": self = .fork
    case "connected" where refused: self = .rejected
    default: return nil
    }
  }

  var line: String {
    switch self {
    case .reconnect: return "Choose an OpenCode key to continue this chat."
    case .fork: return "This chat can only continue in a new chat."
    case .rejected: return "OpenCode refused this chat's key."
    }
  }

  var action: String {
    switch self {
    case .reconnect: return "Choose key"
    case .fork: return "Fork chat"
    case .rejected: return "Replace key"
    }
  }
}

/// The chat's last turn failed because OpenCode refused the key: the error's
/// envelope id, or nil. A fork copies the original's turns, and a refusal in
/// those says nothing about the fork's own key. Nor does one from before the
/// person confirmed the key the chat has now.
func workOpenCodeKeyRefusal(_ transcript: [WorkChatEnvelope], reconnectedAt: String?) -> String? {
  for envelope in transcript.suffix(80).reversed() {
    if envelope.isForkHistory || envelope.event.startsNewProviderContext { return nil }
    switch envelope.event {
    case .error(_, _, let category, _, _, _):
      guard category == WorkBillingFailure.rejectedKey.rawValue else { return nil }
      if let reconnected = workParsedDate(reconnectedAt), let failed = workParsedDate(envelope.timestamp), failed <= reconnected {
        return nil
      }
      return envelope.id
    case .assistantText, .userMessage, .toolCall, .toolResult, .command:
      return nil
    case .done(let status, _, _, _, _, _, _) where status != "failed":
      return nil
    case .status(let status, _, _) where status == "started":
      return nil
    default:
      continue
    }
  }
  return nil
}

enum WorkOpenCodeKeyRead: Equatable {
  case loading
  case failed
  /// The account does not list the chat's computer, so nothing is known about its keys.
  case noMachine
  case ready(OpenCodeKeyChoices)
}

/// What the computer answered. `fork`: it has no session to reconnect, and the
/// person must choose that way.
enum WorkOpenCodeKeyAnswer: Equatable {
  case done
  /// The new chat's id.
  case forked(String)
  case fork
  case failed(String)
}

struct WorkOpenCodeKeyActions {
  let syncService: SyncService
  /// Reads the account now.
  let read: @MainActor () async -> WorkOpenCodeKeyRead
  let confirm: @MainActor (_ fork: Bool, _ choice: AgentChatOpenCodeReconnect) async -> WorkOpenCodeKeyAnswer
  let open: @MainActor (_ chatId: String) -> Void
}

// MARK: - Card

struct WorkOpenCodeKeyCard: View {
  let need: WorkOpenCodeKeyNeed
  let recovery: AgentChatOpenCodeRecovery
  /// OpenCode refused the key in `recovery`.
  let refused: Bool
  let machineName: String
  /// Nil when the phone cannot change this chat's key.
  let actions: WorkOpenCodeKeyActions?
  /// Why it cannot, instead of the button.
  let unavailable: String
  /// Only when the chat can go on without it.
  let onDismiss: (() -> Void)?
  /// The chat runs on the key the person confirmed.
  let onReconnected: () -> Void

  @State private var showsKeys = false
  /// Opens after the sheet is gone: the chat under a sheet can't be replaced.
  @State private var newChatId: String?

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 12) {
        words.frame(minWidth: 150, idealWidth: 150, maxWidth: .infinity, alignment: .leading)
        buttons.fixedSize()
      }
      VStack(alignment: .leading, spacing: 10) {
        words
        buttons
      }
    }
    .workPromptCard(padding: 12, raised: false)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("Work.Chat.OpenCodeKey")
    .sheet(isPresented: $showsKeys, onDismiss: openNewChat) {
      if let actions {
        WorkOpenCodeKeySheet(
          need: need, recovery: recovery, refused: refused, machineName: machineName, actions: actions,
          onReconnected: onReconnected, onForked: { newChatId = $0 }
        )
      }
    }
  }

  private func openNewChat() {
    guard let chatId = newChatId else { return }
    newChatId = nil
    actions?.open(chatId)
  }

  private var words: some View {
    HStack(spacing: 10) {
      ADEBrandTile(brand: .provider("opencode"), size: 26)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(actions == nil && need.blocksSend ? "This chat can't use its OpenCode model now." : need.line)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
        if actions == nil {
          Text(unavailable)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var buttons: some View {
    HStack(spacing: 4) {
      if actions != nil {
        Button(need.action) { showsKeys = true }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
      }
      if let onDismiss {
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss")
      }
    }
  }
}

// MARK: - Sheet

struct WorkOpenCodeKeySheet: View {
  let need: WorkOpenCodeKeyNeed
  let recovery: AgentChatOpenCodeRecovery
  /// OpenCode refused the key in `recovery`. That also holds when only a new chat can go on.
  let refused: Bool
  let machineName: String
  let actions: WorkOpenCodeKeyActions
  let onReconnected: () -> Void
  let onForked: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @State private var read: WorkOpenCodeKeyRead = .loading
  /// Goes up for each new read.
  @State private var reads = 0
  @State private var chosenId: String?
  @State private var busy = false
  @State private var problem: String?
  /// The computer answered that only a new chat can go on.
  @State private var mustFork = false
  private enum KeyDestination: Hashable { case connect, manage }
  @State private var keyDestination: KeyDestination?

  private var fork: Bool { need == .fork || mustFork }
  private var isGo: Bool { recovery.source == "opencode-go" }
  private var modelName: String {
    let model = recovery.modelId.split(separator: "/").last.map(String.init) ?? recovery.modelId
    return workKnownModelDisplayName(recovery.modelId)
      ?? workPrettyModelNameFromId(model.removingPercentEncoding) ?? model
  }

  private var usable: [OpenCodeConsoleKeyRow] {
    if case .ready(let choices) = read { return choices.usable }
    return []
  }

  private var pickable: [OpenCodeConsoleKeyRow] { usable.filter { !isRefused($0) } }

  /// One key is no choice to make. The button still names it, and nothing
  /// happens before that press.
  private var chosen: OpenCodeConsoleKeyRow? {
    pickable.first { $0.id == chosenId } ?? (pickable.count == 1 ? pickable[0] : nil)
  }

  /// The key OpenCode just refused. A new key saved over it has another revision.
  private func isRefused(_ row: OpenCodeConsoleKeyRow) -> Bool {
    refused && recovery.selectionId == "api:\(row.id)" && recovery.keyVersion == row.revision
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          Text(why)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
          content
          if let problem {
            Text(problem)
              .font(.footnote)
              .foregroundStyle(ADEColor.danger)
          }
          if !pickable.isEmpty, dynamicTypeSize.isAccessibilitySize { payer }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
      }
      .scrollBounceBehavior(.basedOnSize)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if !pickable.isEmpty { footer }
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(fork ? "Continue in a new chat" : need == .rejected ? "Replace key" : "Choose a key")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Not now") { dismiss() }.disabled(busy)
        }
      }
      .navigationDestination(item: $keyDestination) { destination in
        SettingsApiKeysPage(syncService: actions.syncService, preset: destination == .connect ? .openCodeConsole : nil)
      }
    }
    // Keep the key suffix and Manage keys above the fixed confirmation button.
    .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large]
      : usable.count > 1 ? [.fraction(0.72), .large] : [.medium, .large])
    .interactiveDismissDisabled(busy)
    // A key is often added on the API keys page and back, so that reads again.
    .task(id: reads) {
      read = .loading
      let answer = await actions.read()
      if !Task.isCancelled { read = answer }
    }
    .onChange(of: keyDestination) { _, destination in
      if destination == nil { reload() }
    }
    // The computer reported a new state, so an older answer is about something that is gone.
    .onChange(of: recovery) {
      if !busy { problem = nil }
    }
    .onChange(of: problem) { _, text in
      if let text { AccessibilityNotification.Announcement(text).post() }
    }
  }

  private var why: String {
    fork
      ? "The original OpenCode session isn't on \(machineName). A new chat gets this chat's history as context. This chat stays as it is."
      : "\(modelName) on \(isGo ? "OpenCode Go" : "OpenCode Zen"). Your history and draft stay here."
  }

  @ViewBuilder
  private var content: some View {
    switch read {
    case .loading:
      ADESettingsRows { ADESettingsLoadingRow(title: "Checking your keys…") }
    case .failed:
      note("Your keys couldn't be read.", action: "Try again", perform: reload)
    case .noMachine:
      note("\(Brand.name) couldn't find \(machineName) in your account.", action: "Try again", perform: reload)
    case .ready(let choices):
      if let empty = choices.empty {
        note(emptyText(empty), action: empty == .noKey ? "Connect OpenCode" : "Manage keys", main: true) {
          keyDestination = empty == .noKey ? .connect : .manage
        }
      } else {
        VStack(alignment: .leading, spacing: 4) {
          ADESettingsRows {
            ForEach(choices.usable) { row in keyRow(row) }
          }
          if pickable.isEmpty {
            Text("Add another key, or save a new key over this one.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.top, 8)
          }
          Button("Manage keys") { keyDestination = .manage }
            .font(.subheadline)
            .tint(ADEColor.accent)
            .frame(minHeight: 44)
        }
        .disabled(busy)
      }
    }
  }

  private func emptyText(_ empty: OpenCodeKeyChoices.Empty) -> String {
    switch empty {
    case .noKey: return "No OpenCode key yet."
    case .elsewhere: return "None of your OpenCode keys is allowed on \(machineName)."
    case .noModel: return "\(modelName) isn't chosen on any of your OpenCode keys here."
    case .off: return "Your OpenCode key for this model is off on \(machineName)."
    }
  }

  private func note(_ text: String, action: String, main: Bool = false, perform: @escaping () -> Void) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(text)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
      Button(action, action: perform)
        .buttonStyle(ADEKitButtonStyle(prominent: main, wide: true, adaptive: true))
    }
  }

  private func keyRow(_ row: OpenCodeConsoleKeyRow) -> some View {
    let refused = isRefused(row)
    let picked = chosen?.id == row.id
    return Button {
      chosenId = row.id
      problem = nil
    } label: {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 2) {
          Text(name(of: row))
            .font(.subheadline.weight(.medium))
            .foregroundStyle(refused ? ADEColor.textSecondary : ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          if let detail = refused ? "Refused" : nonEmptyTrimmed(row.keyTail).map({ "Ends in \($0)" }) {
            Text(detail)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        .multilineTextAlignment(.leading)
        Spacer(minLength: 0)
        Image(systemName: picked ? "checkmark.circle.fill" : "circle")
          .font(.system(size: 20))
          .foregroundStyle(picked ? ADEColor.accent : ADEColor.textMuted)
          .opacity(refused ? 0 : 1)
          .accessibilityHidden(true)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: !refused))
    .disabled(refused)
    .accessibilityAddTraits(picked ? .isSelected : [])
  }

  private func name(of row: OpenCodeConsoleKeyRow) -> String { nonEmptyTrimmed(row.name) ?? "OpenCode key" }

  private var payer: some View {
    Text("New messages use this account's \(isGo ? "Go subscription" : "Zen balance"). Nothing is sent now.")
    .font(.footnote)
    .foregroundStyle(ADEColor.textSecondary)
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var footer: some View {
    VStack(alignment: .leading, spacing: 12) {
      // A very large text scrolls with the keys instead.
      if !dynamicTypeSize.isAccessibilitySize { payer }
      Button(busy ? (fork ? "Forking…" : "Connecting…") : fork ? "Fork with this key" : "Use this key") {
        Task { await confirm() }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, adaptive: true))
      .disabled(chosen == nil || busy)
    }
    .padding(.horizontal, 20)
    .padding(.top, 12)
    .padding(.bottom, 8)
    .background(ADEColor.pageBackground)
  }

  private func reload() {
    problem = nil
    reads += 1
  }

  private func confirm() async {
    guard !busy, let chosen, let revision = chosen.revision else { return }
    let asFork = fork
    busy = true
    problem = nil
    defer { busy = false }
    // What the person saw must still be true when they say yes to it.
    guard case .ready(let choices) = await actions.read() else {
      return fail("Your keys couldn't be checked, so nothing changed. Try again.")
    }
    read = .ready(choices)
    guard let now = choices.usable.first(where: { $0.id == chosen.id }) else {
      chosenId = nil
      return fail("“\(name(of: chosen))” can't be used for this chat any more. Choose another key.")
    }
    chosenId = now.id
    guard now.revision == revision else {
      return fail("“\(name(of: now))” was just changed. Check it, then confirm again.")
    }
    let answer = await actions.confirm(asFork, AgentChatOpenCodeReconnect(
      source: recovery.source, connectionId: now.id, keyVersion: revision, previousKeyVersion: recovery.keyVersion
    ))
    switch answer {
    case .done:
      ADEHaptics.success()
      onReconnected()
      dismiss()
      AccessibilityNotification.Announcement("Connected. Nothing sent.").post()
    case .forked(let chatId):
      ADEHaptics.success()
      onForked(chatId)
      dismiss()
    case .fork:
      // The chosen key stays marked, and the words of the fork explain the second press.
      mustFork = true
      AccessibilityNotification.Announcement(why).post()
    case .failed(let message):
      fail(message)
    }
  }

  private func fail(_ message: String) {
    ADEHaptics.error()
    problem = message
  }
}

#if DEBUG
/// `-adePreviewScreen chat-opencode-key`: the real card and sheet in a fixture
/// chat, over an account and a computer kept in memory. It has no network.
///
/// - `-adePreviewNeed reconnect|fork|rejected`: what the chat needs.
/// - `-adePreviewKeys one|many|none|elsewhere|model|off|error|computer|loading`: the account's answer.
/// - `-adePreviewAnswer done|fork|error|changed`: what a confirm gets back.
/// - `-adePreviewGo`: a Go chat. `-adePreviewSheet`: the sheet is open.
/// - `-adePreviewNoKeyChoice`: a chat whose key the phone can't change.
struct WorkOpenCodeKeyPreviewHost: View {
  @State private var recovery = Self.firstRecovery
  @State private var showsSheet = ProcessInfo.processInfo.arguments.contains("-adePreviewSheet")
  @State private var account = WorkOpenCodeKeyPreviewAccount()

  private static let arguments = ProcessInfo.processInfo.arguments
  private static let need = UserDefaults.standard.string(forKey: "adePreviewNeed") ?? "reconnect"
  private static let machineName = "Mac Studio"
  private static let refusedKey = "11111111-1111-4111-8111-111111111111"

  private static var firstRecovery: AgentChatOpenCodeRecovery {
    let source = arguments.contains("-adePreviewGo") ? "opencode-go" : "opencode"
    let rejected = need == "rejected"
    return AgentChatOpenCodeRecovery(
      state: rejected ? "connected" : need, source: source, modelId: "opencode/\(source)/glm-5.2",
      selectionId: rejected ? "api:\(refusedKey)" : nil, keyVersion: rejected ? "v1" : nil
    )
  }

  private var actions: WorkOpenCodeKeyActions {
    WorkOpenCodeKeyActions(
      syncService: WorkPreviewData.syncService,
      read: { await account.read(modelId: recovery.modelId) },
      confirm: { fork, choice in
        try? await Task.sleep(nanoseconds: 900_000_000)
        let answer = UserDefaults.standard.string(forKey: "adePreviewAnswer")
        if answer == "error" { return .failed("The chat's computer didn't confirm this key. Nothing was sent. Try again.") }
        if fork { return .forked("preview-fork") }
        if answer == "fork" {
          recovery.state = "fork"
          return .fork
        }
        recovery.state = "connected"
        recovery.selectionId = choice.selectionId
        recovery.keyVersion = choice.keyVersion
        recovery.reconnectedAt = WorkPreviewData.iso(minutesAgo: 0)
        return .done
      },
      open: { _ in }
    )
  }

  private var transcript: [WorkChatEnvelope] {
    let session = WorkPreviewData.chatSummary.sessionId
    func at(_ minutesAgo: Int, _ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(sessionId: session, timestamp: WorkPreviewData.iso(minutesAgo: minutesAgo), sequence: sequence, event: event)
    }
    let history = [
      at(12, 1, .userMessage(text: "Why does the checkout total skip the discount?", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      at(11, 2, .assistantText(text: "The total is read before the discount is applied. I moved the read after it, and the cart tests pass.", turnId: "turn-1", itemId: "a1")),
      at(11, 3, .done(status: "completed", summary: "", usage: nil, turnId: "turn-1", model: nil, modelId: nil)),
    ]
    guard Self.need == "rejected" else { return history }
    return history + [
      at(2, 4, .userMessage(text: "Do the same for the invoice total.", attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)),
      at(2, 5, .error(
        message: "The provider rejected the API key.", detail: nil, category: WorkBillingFailure.rejectedKey.rawValue,
        turnId: "turn-2", title: "API key rejected", nextAction: ""
      )),
    ]
  }

  var body: some View {
    let recovery = self.recovery
    let refused = Self.need == "rejected" && recovery.reconnectedAt == nil
    NavigationStack {
      workPreviewChatSessionView(
        transcript: transcript,
        provider: "opencode",
        providerSignInMachineName: Self.machineName,
        editSummary: { summary in
          summary.model = "glm-5.2"
          summary.modelId = recovery.modelId
          summary.openCodeRecovery = recovery
        },
        artifacts: [],
        openCodeKey: Self.arguments.contains("-adePreviewNoKeyChoice") ? nil : actions
      )
    }
    .sheet(isPresented: $showsSheet) {
      if let need = WorkOpenCodeKeyNeed(recovery, refused: refused) {
        WorkOpenCodeKeySheet(
          need: need, recovery: recovery, refused: refused, machineName: Self.machineName, actions: actions,
          onReconnected: {}, onForked: { _ in }
        )
      }
    }
  }
}

/// The answers of the account's key list.
@MainActor
private final class WorkOpenCodeKeyPreviewAccount {
  private var reads = 0

  func read(modelId: String) async -> WorkOpenCodeKeyRead {
    reads += 1
    let keys = UserDefaults.standard.string(forKey: "adePreviewKeys") ?? "one"
    // The first read stays on "Checking your keys…" for a capture.
    try? await Task.sleep(nanoseconds: keys == "loading" ? 600_000_000_000 : 400_000_000)
    if keys == "error" { return .failed }
    if keys == "computer" { return .noMachine }
    let machine = IntegrationMachineOption(
      key: "preview-mac", name: "Mac Studio", subtitle: "Mac", symbol: "desktopcomputer", isCloud: false, online: true
    )
    // A key saved over between the look and the confirm.
    let changed = reads > 1 && UserDefaults.standard.string(forKey: "adePreviewAnswer") == "changed"
    func row(_ id: String, _ name: String, _ tail: String) -> OpenCodeConsoleKeyRow {
      OpenCodeConsoleKeyRow(
        id: id, name: name, keyTail: tail, revision: changed ? "v2" : "v1", openCodeConsole: true, harnesses: ["opencode"],
        models: keys == "model" ? [] : [modelId],
        whereScope: keys == "elsewhere" ? IntegrationWhereScope(whereMode: .only, machines: ["other"]) : .everywhere
      )
    }
    var rows = [row("11111111-1111-4111-8111-111111111111", "OpenCode Work", "7Qx2")]
    if keys == "many" {
      rows += [
        row("22222222-2222-4222-8222-222222222222", "Personal", "m4Lp"),
        row("33333333-3333-4333-8333-333333333333", "Northwind research and platform team, shared", "A9tz"),
      ]
    }
    let off = keys == "off"
      ? [OpenCodeOffTarget(machineKey: machine.key, harness: "opencode", disabled: rows.map { "api:\($0.id)" })] : []
    return .ready(OpenCodeKeyChoices(keys: keys == "none" ? [] : rows, off: off, on: machine, modelId: modelId))
  }
}
#endif
