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

/// "Show every step" in a Lead's menu. It reads the choice as the menu opens,
/// because the list keeps a row that did not change.
struct WorkLeadStepsMenuItem: View {
  let sessionId: String
  @ObservedObject private var steps = WorkLeadStepsStore.shared

  var body: some View {
    let shown = steps.isShown(sessionId)
    Button {
      steps.setShown(!shown, sessionId)
    } label: {
      Label(shown ? "Hide the steps" : "Show every step", systemImage: shown ? "eye.slash" : "eye")
    }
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
    // A chat a scout started reports to that scout's page, not to another chat
    // in Work: the same page desktop's link opens.
    let parentBotId = nonEmptyTrimmed(row?.parentBotId)
    if let row, parentBotId != nil || row.isCtoChild {
      // A chat view can stay open from another project without switching the
      // active one. A legacy row without a `parentBotId` belongs to its own
      // project, so when another project is active open the Hub's Scout list
      // instead of naming the wrong project's scout.
      let activeProjectId = activeProjectId
      let inActiveProject = relatedChatLocation(row.id, of: row.id)
        .map { isActiveProject(id: $0.projectId, rootPath: $0.rootPath) } ?? true
      let sameProject = activeProjectId != nil && inActiveProject
      // A project page needs an open project: with none, the link goes to the
      // Hub's Scouts list (as `daex://bot/<id>` does) instead of a page the
      // root cannot open.
      let scoutInProject = parentBotId != nil || sameProject
      let target: BotsStore.OpenTarget = activeProjectId != nil && scoutInProject ? .projectTab : .hub
      let botId = parentBotId ?? (sameProject ? activeProjectCtoBotId : nil)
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
      laneId = self.laneId(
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

// MARK: - Shared menu items of a lane

struct LaneOpenInWebMenuItem: View {
  let lane: LaneSummary
  let pullRequest: PullRequestListItem?
  var title = "Open in web"

  var body: some View {
    Button {
      let link = SyncMenuSafePublisher.shared.service.laneLink(lane, pullRequest: pullRequest, form: .https)
      guard let url = workWebClientURL(for: link) else { return }
      UIApplication.shared.open(url)
    } label: {
      Label(title, systemImage: "safari")
    }
  }
}

struct LaneCopyMenu: View {
  let lane: LaneSummary
  let pullRequest: PullRequestListItem?
  var title = "Copy"

  private var laneLink: String {
    SyncMenuSafePublisher.shared.service.laneLink(lane, pullRequest: pullRequest, form: .ade)
  }

  private var branch: String {
    normalizedPrBranchName(lane.branchRef).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// The cross-machine form: a branch link identifies work by repo and branch,
  /// so it resolves on any machine that has the repo. It needs an owner/name,
  /// which only a known PR carries here. Without one the lane link is copied,
  /// as on desktop.
  private var branchLink: String {
    guard !branch.isEmpty,
          let owner = pullRequest?.repoOwner, !owner.isEmpty,
          let name = pullRequest?.repoName, !name.isEmpty
    else { return laneLink }
    return LaneDeeplinkHelpers.branchLink(repoOwner: owner, repoName: name, branch: branch)
  }

  var body: some View {
    ADEMenu {
      item("\(Brand.name) lane link", "link", laneLink)
      if !branch.isEmpty { item("Branch name", "textformat", branch) }
      item("Branch link", "arrow.triangle.branch", branchLink)
      if let issue = nonEmptyTrimmed(primaryLaneLinearIssue(for: lane)?.url) {
        item("Linear issue link", "square.on.square", issue)
      }
      if !lane.worktreePath.isEmpty { item("Path", "folder", lane.worktreePath) }
    } label: {
      Label(title, systemImage: "doc.on.doc")
    }
  }

  private func item(_ title: String, _ symbol: String, _ text: @autoclosure @escaping () -> String) -> some View {
    Button { UIPasteboard.general.string = text() } label: { Label(title, systemImage: symbol) }
  }
}

struct LaneEmojiMenu: View {
  let lane: LaneSummary
  let onSet: (String?) -> Void
  /// Any other emoji: `WorkMenuQuestion.emoji`.
  let onAsk: () -> Void

  var body: some View {
    ADEMenu {
      ForEach(workLaneEmojis, id: \.emoji) { option in
        Button { onSet(option.emoji) } label: {
          Text("\(option.emoji)  \(option.name)")
          if lane.emoji == option.emoji { Image(systemName: "checkmark") }
        }
      }
      Divider()
      Button(action: onAsk) { Label("Other…", systemImage: "face.smiling") }
      if lane.emoji != nil {
        Button { onSet(nil) } label: { Label("No emoji", systemImage: "circle.dashed") }
      }
    } label: {
      Label(lane.emoji.map { "Emoji \($0)" } ?? "Emoji", systemImage: "face.smiling")
    }
  }
}

extension SyncService {
  func laneLink(_ lane: LaneSummary, pullRequest: PullRequestListItem?, form: ADEDeeplinkForm) -> String {
    let target = laneDeeplinkTarget(laneId: lane.id)
    return LaneDeeplinkHelpers.laneLink(
      laneId: target.laneId,
      envelope: LaneDeeplinkHelpers.envelope(lane: lane, pullRequest: pullRequest),
      ownership: target.ownership,
      form: form
    )
  }

  func canRenameBranch(of lane: LaneSummary) -> Bool {
    lane.laneType == "worktree" && canInvokeRemoteAction("lanes.renameBranch", targetProjectId: nil, laneId: lane.id)
  }
}

/// Rename branch. The computer says first whether the branch can have a new
/// name: one that is on GitHub or has a pull request can't.
@MainActor
enum LaneBranchRenaming {
  /// Nil: the branch keeps its name, and a toast says why.
  static func ask(_ lane: LaneSummary, sync: SyncService) async -> WorkMenuQuestion? {
    do {
      let place = try sync.place(ofLane: lane.id)
      let check = try await sync.renameLaneBranch(lane.id, to: nil, at: place)
      return saysBlocked(check) ? nil : .renameBranch(lane, branch: normalizedPrBranchName(check.branchRef), place: place)
    } catch {
      sayFailed(error)
      return nil
    }
  }

  static func rename(_ lane: LaneSummary, to name: String, at place: SyncPlace, sync: SyncService) async -> Bool {
    do {
      return saysBlocked(try await sync.renameLaneBranch(lane.id, to: name, at: place)) == false
    } catch {
      sayFailed(error)
      return false
    }
  }

  private static func saysBlocked(_ result: LaneBranchRename) -> Bool {
    guard let reason = result.blocked else { return false }
    ADEHaptics.warning()
    CloudLaneActions.shared.toast = ADEToastMessage(
      text: "Can’t rename \(normalizedPrBranchName(result.branchRef))", kind: .failure, detail: reason
    )
    return true
  }

  private static func sayFailed(_ error: Error) {
    ADEHaptics.error()
    CloudLaneActions.shared.toast = ADEToastMessage(
      text: "Couldn’t rename the branch", kind: .failure, detail: SyncUserFacingError.message(for: error)
    )
  }
}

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
  let onSetEmoji: (LaneSummary, String?) -> Void
  /// A branch has a new name.
  let onRenamed: @MainActor () async -> Void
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
            guard !name.isEmpty, name != branch else { return }
            Task {
              let sync = SyncMenuSafePublisher.shared.service
              if await LaneBranchRenaming.rename(lane, to: name, at: place, sync: sync) { await onRenamed() }
            }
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
