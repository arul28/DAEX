import SwiftUI

// The team board on iPhone: the team an Antigravity swarm or a Claude agent
// team runs in a chat, read from the chat's machine (`chat.getTeamBoard`,
// desktop `shared/types/teamBoard.ts`). Board, Members and Plan, read-only.
// It reads only while it is on screen, every 2 s, passing the cursor back so
// only new posts travel.

// MARK: - Models (desktop `TeamBoardSnapshot`)

struct TeamBoardMember: Decodable, Identifiable, Equatable {
  var id: String { name }
  let name: String
  let role: String?
  let model: String?
  let state: String
  let lead: Bool
  let color: String?
  let lastActivityAt: String?
  let transcriptId: String?
  let transcriptUnavailableReason: String?
}

struct TeamBoardPost: Decodable, Identifiable, Equatable {
  let id: String
  let seq: Double
  let author: String
  let mentions: [String]
  let all: Bool
  let channel: String?
  let summary: String?
  let text: String
  let at: String?
  let system: Bool
}

struct TeamBoardTask: Decodable, Identifiable, Equatable {
  let id: String
  let title: String
  let status: String
  let owner: String?
}

struct TeamBoardGroup: Decodable, Identifiable, Equatable {
  let id: String
  let title: String
  let goal: String?
  let taskIds: [String]
}

struct TeamBoardGoal: Decodable, Equatable {
  let title: String
  let line: String?
}

struct TeamBoardSnapshot: Decodable, Equatable {
  let provider: String
  let teamId: String
  let title: String?
  let goal: TeamBoardGoal?
  let members: [TeamBoardMember]
  var posts: [TeamBoardPost]
  let tasks: [TeamBoardTask]
  let groups: [TeamBoardGroup]
  let cursor: String
  var truncatedBefore: Bool
  let reset: Bool
  let cliConversationId: String?

  var displayTitle: String {
    if let title, !title.isEmpty { return title }
    if let goal { return goal.title }
    return provider == "claude" ? "Agent team" : "Swarm"
  }

  var providerLabel: String { provider == "claude" ? "Claude agent team" : "Antigravity swarm" }
}

/// One row of a member's transcript (desktop `AgentChatSubagentTranscriptMessage`, text only).
struct TeamMemberTranscriptRow: Decodable, Identifiable {
  var id: String { uuid }
  let type: String
  let uuid: String
  let text: String?
  let timestamp: String?
}

extension SyncService {
  /// The chat's team board; nil when the chat runs no team.
  func fetchTeamBoard(sessionId: String, cursor: String?) async throws -> TeamBoardSnapshot? {
    let scope = chatCommandScope(for: sessionId)
    var args: [String: Any] = ["sessionId": sessionId]
    if let cursor { args["cursor"] = cursor }
    let response = try await sendCommand(
      action: chatActionName("chat.getTeamBoard", sessionId: sessionId),
      args: args,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath
    )
    if let payload = response as? [String: Any], payload["queued"] as? Bool == true {
      throw QueuedRemoteCommandError(action: "chat.getTeamBoard")
    }
    if response is NSNull { return nil }
    return try decode(response, as: TeamBoardSnapshot.self)
  }

  /// A team member's own transcript, as the board names it (`transcriptId`).
  func fetchTeamMemberTranscript(sessionId: String, agentId: String) async throws -> [TeamMemberTranscriptRow] {
    let scope = chatCommandScope(for: sessionId)
    let response = try await sendCommand(
      action: chatActionName("chat.getSubagentTranscript", sessionId: sessionId),
      args: ["sessionId": sessionId, "agentId": agentId, "taskId": agentId],
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath
    )
    if response is NSNull { return [] }
    return (try? decode(response, as: [TeamMemberTranscriptRow].self)) ?? []
  }
}

// MARK: - Member colours (desktop `teamBoardModel.memberColorFn`)

/// One colour per member, built once per board: members take distinct
/// palette slots in roster (join) order, after any colour the agent named
/// itself; the lead takes the accent; a name not on the roster uses its hash.
struct TeamBoardColors {
  private static let palette: [UInt32] = [0x5B8DEF, 0x2FA58B, 0xD9813B, 0xC25B9C, 0x7A6FE0, 0x4EA34E, 0xD0564F, 0xB0912E]
  private static let named: [String: Int] = ["blue": 0, "cyan": 1, "orange": 2, "pink": 3, "purple": 4, "green": 5, "red": 6, "yellow": 7]

  private let slots: [String: Int]
  private let leads: Set<String>

  init(members: [TeamBoardMember]) {
    leads = Set(members.filter(\.lead).map(\.name))
    var assigned: [String: Int] = [:]
    var taken = Set<Int>()
    for member in members where !member.lead {
      if let hint = member.color?.lowercased(), let index = Self.named[hint] {
        assigned[member.name] = index
        taken.insert(index)
      }
    }
    var next = 0
    for member in members where !member.lead && assigned[member.name] == nil {
      let index: Int
      if let free = (0..<Self.palette.count).first(where: { !taken.contains($0) }) {
        index = free
      } else {
        index = next % Self.palette.count
        next += 1
      }
      taken.insert(index)
      assigned[member.name] = index
    }
    slots = assigned
  }

  func callAsFunction(_ name: String) -> Color {
    if leads.contains(name) { return ADEColor.accent }
    if let index = slots[name] { return Self.rgb(Self.palette[index]) }
    return Self.hashed(name)
  }

  private static func hashed(_ name: String) -> Color {
    // FNV-1a over UTF-16 code units, as the desktop hashes `charCodeAt`.
    var hash: UInt32 = 0x811c9dc5
    for unit in name.lowercased().utf16 {
      hash ^= UInt32(unit)
      hash = hash &* 0x01000193
    }
    return rgb(palette[Int(hash % UInt32(palette.count))])
  }

  private static func rgb(_ value: UInt32) -> Color {
    Color(
      red: Double((value >> 16) & 0xff) / 255,
      green: Double((value >> 8) & 0xff) / 255,
      blue: Double(value & 0xff) / 255
    )
  }
}

// MARK: - Polling model

@MainActor
final class WorkTeamBoardModel: ObservableObject {
  @Published private(set) var board: TeamBoardSnapshot?
  @Published private(set) var loaded = false
  @Published private(set) var errorText: String?

  private let sessionId: String
  private let maxPosts = 2_000

  init(sessionId: String, fixture: TeamBoardSnapshot? = nil) {
    self.sessionId = sessionId
    if let fixture {
      board = fixture
      loaded = true
    }
  }

  /// Reads until the task is cancelled (the view left the screen). A fixture
  /// board (previews) has no service and is never read.
  func run(syncService: SyncService?) async {
    guard let syncService else { return }
    while !Task.isCancelled {
      await readOnce(syncService: syncService)
      try? await Task.sleep(nanoseconds: board == nil ? 10_000_000_000 : 2_000_000_000)
    }
  }

  func readOnce(syncService: SyncService) async {
    do {
      let held = board
      guard var next = try await syncService.fetchTeamBoard(sessionId: sessionId, cursor: held?.cursor) else {
        board = nil
        loaded = true
        errorText = nil
        return
      }
      let sameTeam = held?.teamId == next.teamId && held?.provider == next.provider && !next.reset
      var posts = sameTeam ? (held?.posts ?? []) : []
      let known = Set(posts.map(\.id))
      let fresh = next.posts.filter { !known.contains($0.id) }
      if !fresh.isEmpty {
        posts.append(contentsOf: fresh)
        posts.sort { $0.seq == $1.seq ? $0.id < $1.id : $0.seq < $1.seq }
      }
      let dropped = posts.count > maxPosts
      if dropped { posts = Array(posts.suffix(maxPosts)) }
      next.truncatedBefore = (sameTeam && held?.truncatedBefore == true) || next.truncatedBefore || dropped
      next.posts = posts
      board = next
      loaded = true
      errorText = nil
    } catch {
      loaded = true
      errorText = error.localizedDescription
    }
  }
}

// MARK: - Entry row (chat info)

/// The chat info sheet's row for the chat's team. Reads once when shown and
/// draws nothing when the chat runs no team.
struct WorkTeamBoardEntry: View {
  let sessionId: String
  let syncService: SyncService
  @StateObject private var model: WorkTeamBoardModel
  @State private var presented = false

  init(sessionId: String, syncService: SyncService) {
    self.sessionId = sessionId
    self.syncService = syncService
    _model = StateObject(wrappedValue: WorkTeamBoardModel(sessionId: sessionId))
  }

  var body: some View {
    Group {
      if let board = model.board {
        Button { presented = true } label: {
          HStack(spacing: 10) {
            Image(systemName: "person.3.fill")
              .font(.footnote)
              .foregroundStyle(ADEColor.accent)
            VStack(alignment: .leading, spacing: 2) {
              Text(board.displayTitle)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              Text(teamCounts(board))
                .font(.caption)
                .foregroundStyle(ADEColor.textMuted)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textMuted)
          }
          .padding(.vertical, 10)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open the team board, \(board.displayTitle)")
        .sheet(isPresented: $presented) {
          WorkTeamBoardView(sessionId: sessionId, syncService: syncService)
        }
      }
    }
    .task { await model.readOnce(syncService: syncService) }
  }
}

private func teamCounts(_ board: TeamBoardSnapshot) -> String {
  // Every member, the lead included, as the desktop board counts them.
  let workers = board.members
  let working = workers.filter { $0.state == "working" }.count
  let waiting = workers.filter { $0.state == "waiting" }.count
  let retired = workers.filter { $0.state == "retired" }.count
  var text = "\(working) working, \(waiting) standing by"
  if retired > 0 { text += ", \(retired) retired" }
  return text
}

// MARK: - Board

struct WorkTeamBoardView: View {
  let sessionId: String
  let syncService: SyncService?
  @StateObject private var model: WorkTeamBoardModel
  @State private var tab: Tab
  @State private var openMember: TeamBoardMember?
  @Environment(\.dismiss) private var dismiss

  enum Tab: String, CaseIterable, Identifiable {
    case board = "Board"
    case members = "Members"
    case plan = "Plan"
    var id: String { rawValue }
  }

  init(sessionId: String, syncService: SyncService?, fixture: TeamBoardSnapshot? = nil, initialTab: Tab = .board) {
    self.sessionId = sessionId
    self.syncService = syncService
    _model = StateObject(wrappedValue: WorkTeamBoardModel(sessionId: sessionId, fixture: fixture))
    _tab = State(initialValue: initialTab)
  }

  var body: some View {
    NavigationStack {
      Group {
        if let board = model.board {
          let colors = TeamBoardColors(members: board.members)
          VStack(alignment: .leading, spacing: 0) {
            // The team's name and kind: plain text, so it may cross the fold.
            VStack(alignment: .leading, spacing: 2) {
              Text(board.displayTitle).font(.headline).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
              Text(teamCounts(board)).font(.caption).foregroundStyle(ADEColor.textMuted)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            switch tab {
            case .board: WorkTeamBoardFeed(board: board, colors: colors)
            case .members: WorkTeamBoardMembers(board: board, colors: colors) { openMember = $0 }
            case .plan: WorkTeamBoardPlan(board: board, colors: colors)
            }
          }
          .navigationTitle(board.providerLabel)
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            // In the bar, not the content: system bar items move out of the
            // fold on iPhone Duo, and a full-width control would sit in it.
            ToolbarItem(placement: .principal) {
              Picker("View", selection: $tab) {
                ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
              }
              .pickerStyle(.segmented)
              .fixedSize()
            }
          }
        } else if model.loaded {
          emptyState
        } else {
          ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .background(ADEColor.pageBackground)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
      .sheet(item: $openMember) { member in
        if let syncService {
          WorkTeamMemberTranscript(
            sessionId: sessionId,
            member: member,
            color: TeamBoardColors(members: model.board?.members ?? [member])(member.name),
            syncService: syncService
          )
        }
      }
    }
    .task { await model.run(syncService: syncService) }
  }

  private var emptyState: some View {
    VStack(spacing: 8) {
      Image(systemName: "person.3")
        .font(.title2)
        .foregroundStyle(ADEColor.textMuted)
      Text(model.errorText == nil ? "This chat runs no team yet." : "The team board could not be read.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
      Text(model.errorText ?? "Start one with /swarm in an Antigravity chat, or ask Claude to create an agent team.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .multilineTextAlignment(.center)
    }
    .padding(32)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

private struct WorkTeamBoardFeed: View {
  let board: TeamBoardSnapshot
  let colors: TeamBoardColors
  /// The list shows its end: a new post scrolls into view only then, so a
  /// busy team never pulls someone away from an older post they are reading.
  @State private var nearBottom = true

  var body: some View {
    ScrollViewReader { proxy in
      List {
        if board.truncatedBefore {
          Text("Older posts are not shown.")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .frame(maxWidth: .infinity)
            .listRowBackground(Color.clear)
        }
        if board.posts.isEmpty {
          Text("No posts yet. Members post here as they work.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textMuted)
            .listRowBackground(Color.clear)
        }
        ForEach(board.posts) { post in
          WorkTeamPostRow(post: post, color: colors(post.author))
            .id(post.id)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
      }
      .listStyle(.plain)
      .scrollIndicators(.hidden)
      .onScrollGeometryChange(for: Bool.self) { geometry in
        geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 80
      } action: { _, isNearBottom in
        nearBottom = isNearBottom
      }
      .onAppear { if let last = board.posts.last { proxy.scrollTo(last.id, anchor: .bottom) } }
      .onChange(of: board.posts.last?.id) { _, last in
        guard let last, nearBottom else { return }
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(last, anchor: .bottom) }
      }
    }
  }
}

private struct WorkTeamPostRow: View {
  let post: TeamBoardPost
  let color: Color

  var body: some View {
    if post.system {
      Text("\(post.text), by \(post.author)")
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .frame(maxWidth: .infinity)
    } else {
      HStack(alignment: .top, spacing: 10) {
        RoundedRectangle(cornerRadius: 1.5)
          .fill(color)
          .frame(width: 3)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(post.author).font(.caption.weight(.semibold)).foregroundStyle(color)
            if post.all {
              Text("to everyone").font(.caption).foregroundStyle(ADEColor.textMuted)
            } else if !post.mentions.isEmpty {
              Text("to \(post.mentions.joined(separator: ", "))").font(.caption).foregroundStyle(ADEColor.textMuted).lineLimit(1)
            }
            if let channel = post.channel {
              Text("#\(channel)").font(.caption2).foregroundStyle(ADEColor.textSecondary)
            }
            Spacer(minLength: 4)
            if let at = post.at, let date = ISO8601DateFormatter.teamBoard.date(from: at) {
              Text(date, style: .time).font(.caption2).foregroundStyle(ADEColor.textMuted)
            }
          }
          if let summary = post.summary, summary != post.text {
            Text(summary).font(.footnote.weight(.medium)).foregroundStyle(ADEColor.textPrimary)
          }
          Text(post.text)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .textSelection(.enabled)
        }
      }
      .padding(.vertical, 4)
    }
  }
}

private extension ISO8601DateFormatter {
  static let teamBoard: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
}

// MARK: - Members

private struct WorkTeamBoardMembers: View {
  let board: TeamBoardSnapshot
  let colors: TeamBoardColors
  let onOpen: (TeamBoardMember) -> Void

  var body: some View {
    List {
      section("Working", board.members.filter { $0.state == "working" })
      section("Standing by", board.members.filter { $0.state == "waiting" })
      section("Retired", board.members.filter { $0.state == "retired" })
    }
    .listStyle(.insetGrouped)
    .scrollContentBackground(.hidden)
    .scrollIndicators(.hidden)
  }

  @ViewBuilder
  private func section(_ title: String, _ members: [TeamBoardMember]) -> some View {
    if !members.isEmpty {
      Section("\(title) \(members.count)") {
        ForEach(members) { member in
          let color = colors(member.name)
          let latest = board.posts.last { $0.author == member.name && !$0.system }
          // A member with no transcript (the lead, which is this chat) gets no
          // action and no arrow, but keeps its colour: `.disabled` would grey it.
          Button { if member.transcriptId != nil { onOpen(member) } } label: {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Circle().fill(color).frame(width: 8, height: 8)
                Text(member.name).font(.subheadline.weight(.semibold)).foregroundStyle(color)
                if member.lead {
                  Text("Lead").font(.caption2).foregroundStyle(ADEColor.textSecondary)
                }
                Spacer()
                if member.transcriptId != nil {
                  Image(systemName: "chevron.right").font(.caption2).foregroundStyle(ADEColor.textMuted)
                }
              }
              let detail = [member.lead ? nil : member.role, member.model].compactMap { $0 }.joined(separator: ", ")
              if !detail.isEmpty {
                Text(detail).font(.caption).foregroundStyle(ADEColor.textMuted)
              }
              if let latest {
                Text(latest.summary ?? latest.text).font(.caption).italic().foregroundStyle(ADEColor.textSecondary).lineLimit(2)
              }
              if member.transcriptId == nil, let reason = member.transcriptUnavailableReason {
                Text(reason).font(.caption2).foregroundStyle(ADEColor.textMuted)
              }
            }
            .opacity(member.state == "retired" ? 0.6 : 1)
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(member.transcriptId == nil ? [] : .isButton)
          .listRowBackground(ADEColor.cardBackground)
        }
      }
    }
  }
}

private struct WorkTeamMemberTranscript: View {
  let sessionId: String
  let member: TeamBoardMember
  /// The member's board colour.
  let color: Color
  let syncService: SyncService
  @State private var rows: [TeamMemberTranscriptRow]?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      Group {
        if let rows {
          let shown = rows.filter { !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
          if shown.isEmpty {
            Text("No transcript yet.").font(.footnote).foregroundStyle(ADEColor.textMuted)
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          } else {
            List(shown) { row in
              VStack(alignment: .leading, spacing: 3) {
                Text(row.type == "user" ? "Message" : row.type == "assistant" ? member.name : "Note")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(row.type == "assistant" ? color : ADEColor.textMuted)
                Text(row.text ?? "").font(.footnote).foregroundStyle(ADEColor.textSecondary).textSelection(.enabled)
              }
              .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .scrollIndicators(.hidden)
          }
        } else {
          ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .background(ADEColor.pageBackground)
      .navigationTitle(member.name)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
    .task {
      guard let id = member.transcriptId else { rows = []; return }
      // Read again while the sheet is open: a member keeps working, or wakes,
      // after it opens. Often while it works, slowly otherwise; a retired
      // member writes nothing more, so one read with rows is enough. A
      // failed or empty read keeps the rows shown and is tried again.
      var read = false
      while !Task.isCancelled {
        if let fetched = try? await syncService.fetchTeamMemberTranscript(sessionId: sessionId, agentId: id) {
          rows = fetched
          // The host answers an unreadable log with no rows, not an error:
          // only rows end the reads for a retired member.
          read = !fetched.isEmpty
        } else if rows == nil {
          rows = []
        }
        if member.state == "retired" && read { return }
        try? await Task.sleep(for: .seconds(member.state == "working" ? 3 : 10))
      }
    }
  }
}

// MARK: - Plan

private struct WorkTeamBoardPlan: View {
  let board: TeamBoardSnapshot
  let colors: TeamBoardColors

  /// Each task's status comes from the host (agy's `[done]` posts, a Claude
  /// team's task list).
  private var tasks: [TeamBoardTask] { board.tasks }

  var body: some View {
    List {
      if let goal = board.goal {
        Section {
          VStack(alignment: .leading, spacing: 3) {
            Text(goal.title).font(.headline).foregroundStyle(ADEColor.textPrimary)
            if let line = goal.line { Text(line).font(.footnote).foregroundStyle(ADEColor.textSecondary) }
          }
        }
        .listRowBackground(ADEColor.cardBackground)
      }
      if tasks.isEmpty {
        Text(board.provider == "claude" ? "This team keeps no task list." : "The coordinator has not written a plan yet.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .listRowBackground(Color.clear)
      } else {
        let grouped = Set(board.groups.flatMap(\.taskIds))
        ForEach(board.groups) { group in
          let groupTasks = group.taskIds.compactMap { id in tasks.first { $0.id == id } }
          if !groupTasks.isEmpty {
            Section {
              ForEach(groupTasks) { taskRow($0) }
            } header: {
              Text(group.title)
            } footer: {
              if let goal = group.goal { Text(goal) }
            }
          }
        }
        let loose = tasks.filter { !grouped.contains($0.id) }
        if !loose.isEmpty {
          Section(board.groups.isEmpty ? "Tasks" : "Other tasks") {
            ForEach(loose) { taskRow($0) }
          }
        }
      }
    }
    .listStyle(.insetGrouped)
    .scrollContentBackground(.hidden)
    .scrollIndicators(.hidden)
  }

  private func taskRow(_ task: TeamBoardTask) -> some View {
    HStack(spacing: 8) {
      Image(systemName: task.status == "completed" ? "checkmark.circle.fill" : task.status == "in_progress" ? "circle.dotted.circle" : "circle")
        .font(.footnote)
        .foregroundStyle(task.status == "completed" ? ADEColor.success : task.status == "in_progress" ? ADEColor.accent : ADEColor.textMuted)
        .accessibilityLabel(task.status == "completed" ? "Done" : task.status == "in_progress" ? "In progress" : "Not started")
      Text(task.title)
        .font(.footnote)
        .foregroundStyle(task.status == "completed" ? ADEColor.textMuted : ADEColor.textPrimary)
      Spacer(minLength: 4)
      if let owner = task.owner {
        Text(owner).font(.caption).foregroundStyle(colors(owner))
      }
    }
    .listRowBackground(ADEColor.cardBackground)
  }
}

// MARK: - Team start (transcript)

/// The agent that a tool card's call starts a team for, the same rule as the
/// desktop's `teamBoardModel.readTeamStart`: agy's `swarm`/`manage_swarm`
/// (also `…__manage_swarm`), Claude's `TeamCreate`, or a Claude `Agent`/`Task`
/// call that names a `team_name`.
func workTeamStartProvider(_ card: WorkToolCardModel) -> String? {
  let tool = card.toolName.trimmingCharacters(in: .whitespacesAndNewlines)
  if tool == "swarm" || tool == "manage_swarm" || tool.hasSuffix("__manage_swarm") { return "antigravity" }
  if tool == "TeamCreate" { return "claude" }
  // Parse only a call that can name a team: most Agent calls do not.
  guard tool == "Agent" || tool == "Task",
        let argsText = card.argsText, argsText.contains("team_name"),
        let data = argsText.data(using: .utf8),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let team = object["team_name"] as? String,
        !team.trimmingCharacters(in: .whitespaces).isEmpty
  else { return nil }
  return "claude"
}

/// The chat's machine serves the team board (`chat.getTeamBoard`). A personal
/// or scout chat, or an older host, does not: the board's ways in stay hidden.
/// A scout chat's actions go through `bots.call`, which the host advertises
/// whatever method it carries, and the scout router has no team board.
@MainActor
func workTeamBoardServed(sessionId: String) -> Bool {
  #if DEBUG
  if WorkTeamBoardPreviewData.servedInPreview { return true }
  #endif
  let service = SyncMenuSafePublisher.shared.service
  guard !service.chatActionName("chat.getTeamBoard", sessionId: sessionId).hasPrefix(botsCallPseudoActionPrefix) else {
    return false
  }
  return service.supportsChatRemoteAction("chat.getTeamBoard", sessionId: sessionId)
}

/// Opens the chat's team board from the call that started the team.
struct WorkTeamStartButton: View {
  let sessionId: String
  @State private var presented = false

  var body: some View {
    Button { presented = true } label: {
      Label("Open team board", systemImage: "person.3.fill")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ADEColor.accent.opacity(0.10), in: Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Open this chat's team board")
    .sheet(isPresented: $presented) {
      WorkTeamBoardView(sessionId: sessionId, syncService: SyncMenuSafePublisher.shared.service)
    }
  }
}

// MARK: - Swarm link (`sidecar://swarm/swarm_board/...`)

/// Antigravity's Swarm UI link, which DAEX opens as the chat's team board
/// (desktop `teamBoardModel.isSwarmBoardLink`).
func workIsSwarmBoardLink(_ url: URL) -> Bool {
  url.scheme?.lowercased() == "sidecar" && url.host?.lowercased() == "swarm"
    && url.path.lowercased().hasPrefix("/swarm_board")
}

private struct WorkTeamBoardSessionIdKey: EnvironmentKey {
  static let defaultValue: String? = nil
}

extension EnvironmentValues {
  /// The chat whose messages render below: a swarm link opens its team board.
  /// Nil on surfaces with no chat behind the text.
  var workTeamBoardSessionId: String? {
    get { self[WorkTeamBoardSessionIdKey.self] }
    set { self[WorkTeamBoardSessionIdKey.self] = newValue }
  }
}

#if DEBUG
// MARK: - Preview data (`-adePreviewScreen team-board`)

enum WorkTeamBoardPreviewData {
  /// The `chat-team-start` preview screen has no host to ask; it shows the
  /// board button as a host that serves the board would.
  nonisolated(unsafe) static var servedInPreview = false

  private static func iso(_ minutesAgo: Double) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: Date().addingTimeInterval(-minutesAgo * 60))
  }

  private static func member(_ name: String, role: String, model: String, state: String, lead: Bool = false) -> TeamBoardMember {
    TeamBoardMember(
      name: name, role: role, model: model, state: state, lead: lead, color: nil,
      lastActivityAt: iso(state == "working" ? 1 : 9),
      transcriptId: lead ? nil : "preview-\(name)",
      transcriptUnavailableReason: lead ? "The coordinator is this chat." : nil
    )
  }

  private static func post(_ seq: Double, _ author: String, _ text: String, to: [String], channel: String? = nil, system: Bool = false) -> TeamBoardPost {
    TeamBoardPost(id: "seq:\(Int(seq))", seq: seq, author: author, mentions: to, all: false, channel: channel, summary: nil, text: text, at: iso(22 - seq * 1.5), system: system)
  }

  static let swarm = TeamBoardSnapshot(
    provider: "antigravity",
    teamId: "preview-coordinator",
    title: "Coupon checkout",
    goal: TeamBoardGoal(title: "Coupon checkout", line: "API, cart UI and a check in both themes."),
    members: [
      member("coordinator", role: "coordinator", model: "gemini-4-neon", state: "working", lead: true),
      member("checkout-api", role: "worker", model: "gemini-4-hydrogen-low", state: "working"),
      member("cart-ui", role: "worker", model: "claude-sonnet-5-5", state: "working"),
      member("verifier", role: "worker", model: "gemini-4-carbon-low", state: "waiting"),
      member("fixtures", role: "worker", model: "gemini-4-hydrogen-low", state: "retired"),
    ],
    posts: [
      post(1, "coordinator", "@checkout-api @cart-ui @fixtures Splitting the coupon work. Briefs are in your first message.", to: ["checkout-api", "cart-ui", "fixtures"]),
      post(2, "fixtures", "[done] Seeded three coupon fixtures in test/fixtures/coupons.json.", to: []),
      post(3, "checkout-api", "@cart-ui The response carries discountCents and a reason when a code is refused.", to: ["cart-ui"]),
      post(4, "coordinator", "Opened #perf: Checkout latency", to: [], channel: "perf", system: true),
      post(5, "checkout-api", "p95 for apply-coupon is 64 ms after batching the line lookups.", to: [], channel: "perf"),
      post(6, "cart-ui", "@verifier Ready for a look: the code field, the refused state and the total row.", to: ["verifier"]),
      post(7, "verifier", "@cart-ui The refused state reads well. On a narrow screen the total wraps; keep it on one line.", to: ["cart-ui"]),
    ],
    tasks: [
      TeamBoardTask(id: "checkout-api", title: "Coupon endpoint with refusal reasons", status: "in_progress", owner: "checkout-api"),
      TeamBoardTask(id: "fixtures", title: "Coupon fixtures", status: "completed", owner: "fixtures"),
      TeamBoardTask(id: "cart-ui", title: "Code field and total row", status: "in_progress", owner: "cart-ui"),
      TeamBoardTask(id: "verifier", title: "Check both themes", status: "other", owner: "verifier"),
    ],
    groups: [
      TeamBoardGroup(id: "t-api", title: "Coupons apply at checkout", goal: "A code changes the total or says why not.", taskIds: ["checkout-api", "fixtures"]),
      TeamBoardGroup(id: "t-ui", title: "The cart shows it", goal: "The field, the refusal and the total read well.", taskIds: ["cart-ui", "verifier"]),
    ],
    cursor: "7",
    truncatedBefore: false,
    reset: false,
    cliConversationId: "preview-coordinator"
  )
}
#endif
