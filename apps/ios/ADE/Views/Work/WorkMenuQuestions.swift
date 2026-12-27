import SwiftUI

// What the menus of a lane and of a chat ask in a question or a sheet, for the
// Work list and the open chat: the branch's new name, any emoji, the chat's
// fallback chain. Desktop: `laneContextMenuItems.tsx`, `SessionContextMenu.tsx`.

// MARK: - A Lead's steps

/// The Leads whose chat shows every step, kept on this phone. A Lead's chat is
/// quiet by default (`workLeadTimelineEntries`). Desktop: `leadApi.ts`.
@MainActor
final class WorkLeadStepsStore: ObservableObject {
  static let shared = WorkLeadStepsStore()
  private static let key = "ade.lead.showBackgroundActivity.v1"
  private static let limit = 100

  @Published private(set) var shownIds: [String]

  private init() {
    shownIds = UserDefaults.standard.stringArray(forKey: Self.key) ?? []
  }

  func isShown(_ sessionId: String) -> Bool { shownIds.contains(sessionId) }

  func setShown(_ shown: Bool, _ sessionId: String) {
    let others = shownIds.filter { $0 != sessionId }
    shownIds = Array((shown ? others + [sessionId] : others).suffix(Self.limit))
    UserDefaults.standard.set(shownIds, forKey: Self.key)
  }
}

// MARK: - Commands

/// `lanes.renameBranch`: the lane's branch, and why it can't have a new name.
struct LaneBranchRename: Decodable, Equatable {
  let branchRef: String
  var blocked: String?
}

extension SyncService {
  /// With no `name` the computer only answers whether the branch can be renamed.
  func renameLaneBranch(_ laneId: String, to name: String?, at place: SyncPlace) async throws -> LaneBranchRename {
    let target = try commandTarget(ofLane: laneId, at: place)
    var args: [String: Any] = ["laneId": laneId]
    if let name { args["branchName"] = name } else { args["dryRun"] = true }
    return try await sendDecodableCommand(
      action: "lanes.renameBranch",
      args: args,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      queueWhenOffline: false,
      as: LaneBranchRename.self
    )
  }

  /// Where the accounts and the models of a chat are read: its own computer.
  /// Nil while that computer is not connected.
  func accountsHost(ofChat sessionId: String) -> ProviderAccountsHost? {
    if let remote = remoteChatConnection(for: sessionId) { return remote }
    return isRemoteMachineChat(sessionId: sessionId) ? nil : self
  }

  /// Opens the chat that started `sessionId` (`row`), on that chat's own computer.
  func openParentChat(of row: TerminalSessionSummary?, sessionId: String, reportingTo reference: String?) {
    // A chat the CTO or a scout started reports to that page, not to another
    // chat in Work: the same page desktop's link opens. The project CTO has no
    // `parentBotId` (only scouts do), so its own id comes from the project.
    if let row, row.isCtoChild {
      // A chat view can stay open from another project without switching the
      // active one. Its project CTO is not this project's CTO, so the link
      // opens the Hub's Scout list instead of naming the wrong CTO.
      let activeProjectId = activeProjectId
      let inActiveProject = relatedChatLocation(row.id, of: row.id)
        .map { isActiveProject(id: $0.projectId, rootPath: $0.rootPath) } ?? true
      let sameProject = activeProjectId != nil && inActiveProject
      // A project page needs an open project: with none, the link goes to the
      // Hub's Scouts list (as `daex://bot/<id>` does) instead of a page the
      // root cannot open.
      let scoutInProject = row.parentBotId != nil || sameProject
      let target: BotsStore.OpenTarget = activeProjectId != nil && scoutInProject ? .projectTab : .hub
      let botId = row.parentBotId ?? (sameProject ? activeProjectCtoBotId : nil)
      BotsStore.shared.requestOpen(botId: botId, target: target)
      return
    }
    guard let rawParentId = nonEmptyTrimmed(reference), let parentId = workParentChatRowId(rawParentId) else { return }
    let foreignParent = workParseForeignCallerSessionId(rawParentId)
    let laneId: String?
    // A plain parent id is a chat of this chat's own copy of the project;
    // `remote:<device>:<chat>` names the parent's machine.
    let parentLocation = foreignParent.map {
      fleetChatLocation(
        sessionId: parentId,
        preferredMachineKey: HiddenMachineStore.fleetKey(deviceId: $0.peerDeviceId)
      )
    } ?? relatedChatLocation(parentId, of: sessionId)
    if let location = parentLocation {
      laneId = navigationLaneId(of: location)
    } else if let remote = remoteMachineChat(sessionId: parentId),
              let rosterChat = remoteMachineRosterChat(sessionId: parentId) {
      laneId = laneId(
        workRemoteLaneId(machineKey: remote.machineKey, laneId: rosterChat.laneId), ofChat: parentId
      )
    } else if foreignParent != nil {
      // Parent lives on another machine not currently in the fleet roster: let
      // external owner resolution locate its machine rather than opening on the
      // child's lane.
      requestedWorkSessionNavigation = WorkSessionNavigationRequest(
        sessionId: parentId,
        origin: .external
      )
      return
    } else {
      laneId = row?.laneId
    }
    requestedWorkSessionNavigation = WorkSessionNavigationRequest(
      sessionId: parentId,
      laneId: laneId
    )
  }
}

/// One emoji, or nil for anything else. Desktop: `normalizeLaneEmoji`.
func workSingleEmoji(_ text: String) -> String? {
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  guard trimmed.count == 1, let character = trimmed.first else { return nil }
  let scalars = character.unicodeScalars
  let isEmoji = scalars.contains { $0.properties.isEmojiPresentation }
    || (scalars.count > 1 && scalars.contains { $0.value == 0xFE0F || $0.value == 0x20E3 })
  return isEmoji ? trimmed : nil
}

/// The first of the desktop's emoji for a lane (`LANE_EMOJI_OPTIONS`).
let workLaneEmojis: [(emoji: String, name: String)] = [
  ("🐛", "Bug"), ("✨", "Feature"), ("💡", "Idea"), ("🧪", "Tests"), ("🎨", "Design"), ("📝", "Writing"),
  ("🔬", "Research"), ("⚡", "Speed"), ("🚀", "Release"), ("🔒", "Security"), ("🔧", "Repair"), ("🧹", "Cleanup"),
]

// MARK: - Questions

enum WorkMenuQuestion: Identifiable {
  case renameBranch(LaneSummary, branch: String, place: SyncPlace)
  case emoji(LaneSummary)
  case fallbackChain(WorkSessionTarget)

  var id: String {
    switch self {
    case .renameBranch(let lane, _, _): return "branch:\(lane.id)"
    case .emoji(let lane): return "emoji:\(lane.id)"
    case .fallbackChain(let chat): return "chain:\(chat.id)"
    }
  }

  fileprivate var chat: WorkSessionTarget? {
    if case .fallbackChain(let chat) = self { return chat }
    return nil
  }
}

struct WorkMenuQuestions: ViewModifier {
  @Binding var question: WorkMenuQuestion?
  let onRenameBranch: (LaneSummary, String, SyncPlace) -> Void
  let onSetEmoji: (LaneSummary, String?) -> Void
  @State private var text = ""

  func body(content: Content) -> some View {
    content
      .alert(title, isPresented: asks, presenting: question) { question in
        switch question {
        case .renameBranch(let lane, let branch, let place):
          TextField("Branch name", text: $text)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
          Button("Cancel", role: .cancel) {}
          Button("Rename") {
            let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty, name != branch { onRenameBranch(lane, name, place) }
          }
        case .emoji(let lane):
          TextField("One emoji", text: $text)
          Button("Cancel", role: .cancel) {}
          Button("Set") {
            if let emoji = workSingleEmoji(text) {
              onSetEmoji(lane, emoji)
            } else {
              ADEHaptics.error()
              CloudLaneActions.shared.toast = ADEToastMessage(text: "Type one emoji", kind: .failure)
            }
          }
        case .fallbackChain:
          EmptyView()
        }
      } message: { question in
        switch question {
        case .renameBranch(let lane, _, _):
          Text("The lane \(lane.name) keeps its name. Only its branch changes.")
        case .emoji(let lane):
          Text("It shows beside \(lane.displayName).")
        case .fallbackChain:
          EmptyView()
        }
      }
      .onChange(of: question?.id) { _, _ in
        if case .renameBranch(_, let branch, _) = question { text = branch } else { text = "" }
      }
      .sheet(item: Binding(get: { question?.chat }, set: { if $0 == nil { question = nil } })) { chat in
        WorkChatFallbackChainSheet(chat: chat)
      }
  }

  private var title: String {
    if case .emoji = question { return "Lane emoji" }
    return "Rename branch"
  }

  private var asks: Binding<Bool> {
    Binding(
      get: { question != nil && question?.chat == nil },
      set: { if !$0, question?.chat == nil { question = nil } }
    )
  }
}

// MARK: - Fallback chain

/// A chat's fallback chain, read from its own computer and saved there.
struct WorkChatFallbackChainSheet: View {
  let chat: WorkSessionTarget
  @Environment(\.dismiss) private var dismiss
  @State private var view: AgentChatFallbackChainView?
  @State private var problem: String?
  @State private var attempt = 0

  private var sync: SyncService { SyncMenuSafePublisher.shared.service }

  var body: some View {
    if let view, view.supported {
      CtoFallbackChainEditor(
        view: view,
        accent: ADEColor.accent,
        isFixture: false,
        // On a backup the chat runs another account for now.
        mainAccountId: view.activeStepIndex == nil ? sync.chatSummaryCache[chat.id]?.instanceId : nil,
        owner: .chat(chat.id),
        onSave: save
      )
    } else {
      NavigationStack {
        Group {
          if let problem = problem ?? view?.unsupportedReason {
            ContentUnavailableView {
              Label("Fallback chain", systemImage: "arrow.triangle.swap")
            } description: {
              Text(problem)
            } actions: {
              if view == nil {
                Button("Try again") { attempt += 1 }
                  .buttonStyle(ADEKitButtonStyle(adaptive: true))
              }
            }
          } else {
            ProgressView().accessibilityLabel("Loading the fallback chain")
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .adeScreenBackground()
        .navigationTitle("Fallback chain")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        }
      }
      .task(id: attempt) { await load() }
    }
  }

  private func load() async {
    problem = nil
    do {
      _ = try sync.commandTarget(ofSession: chat.id, at: chat.place)
      let read = try await sync.getChatFallbackChain(sessionId: chat.id)
      if !read.supported, read.unsupportedReason == nil { problem = "This chat can’t have a fallback chain." }
      view = read
    } catch is CancellationError {
    } catch {
      problem = SyncUserFacingError.message(for: error)
    }
  }

  private func save(_ draft: AgentChatFallbackChain?) async -> String? {
    do {
      _ = try sync.commandTarget(ofSession: chat.id, at: chat.place)
      _ = try await sync.setChatFallbackChain(
        sessionId: chat.id,
        chain: draft.flatMap { AgentChatFallbackChainInput($0, sendsTriggers: view?.supportedTriggers != nil) }
      )
      ADEHaptics.light()
      return nil
    } catch {
      ADEHaptics.error()
      return SyncUserFacingError.message(for: error)
    }
  }
}

extension AgentChatFallbackChainInput {
  /// Nil for a chain with no backups: that clears it. A computer from before
  /// triggers gets none.
  init?(_ chain: AgentChatFallbackChain, sendsTriggers: Bool) {
    guard !chain.steps.isEmpty else { return nil }
    self.init(
      steps: chain.steps.map { AgentChatFallbackStepInput(modelId: $0.modelId, reasoningEffort: $0.reasoningEffort, account: $0.account) },
      end: chain.end,
      returnWhenReset: chain.returnWhenReset,
      triggers: sendsTriggers ? chain.triggers.map(\.rawValue) : nil
    )
  }
}
