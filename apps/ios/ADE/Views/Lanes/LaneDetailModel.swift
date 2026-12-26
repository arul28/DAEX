import SwiftUI

/// A tap on a lane's Git page as it looks once the computer has done it, drawn
/// over the last read until then.
enum LaneGitChange: Equatable {
  case stage(Set<String>)
  case unstage(Set<String>)
  case discard(Set<String>)
  case restoreStaged(Set<String>)
  /// `sha` names its row until the computer made it (`isPending`), and
  /// `headSha` is the commit it goes on top of.
  case commit(sha: String, subject: String, amend: Bool, headSha: String?)

  /// Moves files only: independent of the other taps.
  var isAboutFiles: Bool {
    if case .commit = self { return false }
    return true
  }
}

extension GitCommitSummary {
  fileprivate static let pendingPrefix = "pending-"
  /// Tapped, and not made by the computer yet.
  var isPending: Bool { sha.hasPrefix(Self.pendingPrefix) }
}

extension LaneDetailPayload {
  /// The lane with `change` made. Changes nothing where the lane already has
  /// it, so it can be drawn over an answer from before or after the command.
  mutating func apply(_ change: LaneGitChange) {
    var files = diffChanges ?? DiffChanges(unstaged: [], staged: [])
    switch change {
    case .stage(let paths):
      let moved = files.unstaged.filter { paths.contains($0.path) }
      files.unstaged.removeAll { paths.contains($0.path) }
      Self.add(moved, to: &files.staged, newFileKind: "added")
    case .unstage(let paths):
      let moved = files.staged.filter { paths.contains($0.path) }
      files.staged.removeAll { paths.contains($0.path) }
      Self.add(moved, to: &files.unstaged, newFileKind: "untracked")
    case .discard(let paths):
      files.unstaged.removeAll { paths.contains($0.path) }
    case .restoreStaged(let paths):
      files.staged.removeAll { paths.contains($0.path) }
      files.unstaged.removeAll { paths.contains($0.path) }
    case .commit(let sha, let subject, let amend, let headSha):
      guard recentCommits.first?.sha == headSha else { return }
      files.staged = []
      if amend {
        if !subject.isEmpty, !recentCommits.isEmpty { recentCommits[0].subject = subject }
      } else {
        recentCommits.insert(
          GitCommitSummary(
            sha: sha,
            shortSha: "",
            parents: headSha.map { [$0] } ?? [],
            authorName: "",
            authoredAt: "",
            subject: subject.isEmpty ? "New commit" : subject,
            pushed: false
          ),
          at: 0
        )
        syncStatus?.ahead += 1
        lane.status.ahead += 1
      }
    }
    diffChanges = files
    lane.status.dirty = !files.staged.isEmpty || !files.unstaged.isEmpty
  }

  /// Each file where the computer lists it: by path, in either section.
  private static func add(_ moved: [FileChange], to files: inout [FileChange], newFileKind: String) {
    for var file in moved where !files.contains(where: { $0.path == file.path }) {
      if file.kind == "untracked" || file.kind == "added" { file.kind = newFileKind }
      let index = files.firstIndex { $0.path > file.path } ?? files.endIndex
      files.insert(file, at: index)
    }
  }
}

/// One lane's page: what it shows, what was typed in it, and the git commands
/// asked for there. It outlives the view (`ScreenMemory`), so a fold or a
/// second visit builds the page on the same content.
///
/// Commands run one at a time, in the order they were tapped. File moves and
/// commits are drawn at once; the others show their progress in their own row.
/// The computer is read once when they are done, and its answer replaces what
/// was drawn only if it was asked for after them.
@MainActor
@Observable
final class LaneDetailModel {
  struct Command {
    let id = UUID()
    /// The project it was asked for in.
    fileprivate(set) var project: SyncService.OpenProject?
    /// Names it in its row while it runs. Nil for one that is drawn at once.
    var label: String?
    var change: LaneGitChange?
    /// The toast's headline when it fails.
    var failure: String
    /// After it, the Lanes list has to be read again too.
    var refreshRoot: (@MainActor () async -> Void)?
    var undo: (@MainActor () -> Void)?
    var send: @MainActor () async throws -> Void
  }

  struct AuthProblem: Identifiable {
    let id = UUID()
    let message: String
  }

  private struct Edit {
    let id: UUID
    let change: LaneGitChange
    /// When its command ended, on `clock`.
    var endedAt: Int?
  }

  private struct RemoteRead {
    let startedAt: Int
    /// Ends with what went wrong, if anything did.
    let task: Task<(any Error)?, Never>
  }

  let laneId: String
  @ObservationIgnored private let sync: SyncService

  /// The last read, with the taps that are not in it yet drawn over it.
  private(set) var detail: LaneDetailPayload?
  private(set) var pullRequests: [PullRequestListItem] = []
  /// Why the page has nothing to show, once a read has failed.
  private(set) var readError: String?
  /// The command whose row shows progress. Nothing else can be asked for then.
  private(set) var busyAction: String?
  var toast: ADEToastMessage?
  /// GitHub refused the computer's sign-in: the sheet that fixes it.
  var authProblem: AuthProblem?

  var commitMessage = ""
  var amendCommit = false
  var stashMessage = ""

  private(set) var branchChanges: BranchDiffChanges?
  private(set) var branchError: String?
  var branchExpanded = false
  /// A commit's files, by its sha: they never change.
  private(set) var commitFiles: [String: [String]] = [:]
  /// The Git page's top row, for a page that is built again after a fold.
  @ObservationIgnored let gitPlace = ListPlace()

  @ObservationIgnored private var lastRead: LaneDetailPayload?
  @ObservationIgnored private var edits: [Edit] = []
  @ObservationIgnored private var queue: [Command] = []
  @ObservationIgnored private var worker: Task<Void, Never>?
  @ObservationIgnored private var remoteRead: RemoteRead?
  @ObservationIgnored private var phoneRead: Task<Void, Never>?
  @ObservationIgnored private var phoneCopyMovedAgain = false
  /// Orders reads and commands: a read shows a command only if it began later.
  @ObservationIgnored private var clock = 0
  @ObservationIgnored private var commandEndedAt = 0
  @ObservationIgnored private var remoteShownAt = 0
  /// When the read that is shown was asked for.
  @ObservationIgnored private var shownReadStartedAt = 0

  private init(laneId: String, sync: SyncService) {
    self.laneId = laneId
    self.sync = sync
    // Another computer's lane has no saved copy on the phone.
    guard workParseRemoteLaneId(laneId) == nil,
          let saved = sync.firstFrameRead({
            ($0.fetchLaneDetail(laneId: laneId), $0.fetchPullRequestListItems(forLane: laneId))
          }) else { return }
    lastRead = saved.value.0
    detail = saved.value.0
    pullRequests = saved.value.1
  }

  /// The lane's page as it was left. `surface` keeps the pages that can be on
  /// screen together (the tab's, a sheet's, the Work tools') apart.
  static func remembered(laneId: String, surface: String, sync: SyncService) -> LaneDetailModel {
    let key = "lane-\(surface):\(laneId)"
    if let model: LaneDetailModel = ScreenMemory.shared.value(key, scope: sync.screenScope) { return model }
    let model = LaneDetailModel(laneId: laneId, sync: sync)
    ScreenMemory.shared.store(model, key, scope: sync.screenScope)
    return model
  }

  private func tick() -> Int {
    clock += 1
    return clock
  }

  private func redraw() {
    var next = lastRead
    for edit in edits { next?.apply(edit.change) }
    if detail != next { detail = next }
  }

  // MARK: Reads

  /// The phone's own copy.
  func readPhone() async {
    let startedAt = tick()
    let saved = try? await sync.fetchLaneDetail(laneId: laneId)
    let pulls = try? await sync.fetchPullRequestListItems(laneId: laneId)
    // The computer answered meanwhile: its answer is newer.
    if remoteShownAt < startedAt, let saved {
      lastRead = saved
      redraw()
    }
    if let pulls, pullRequests != pulls { pullRequests = pulls }
  }

  /// The phone's copy moved. Bursts share one read, and end on a last one.
  func phoneCopyChanged() {
    guard phoneRead == nil else {
      phoneCopyMovedAgain = true
      return
    }
    phoneRead = Task {
      repeat {
        phoneCopyMovedAgain = false
        await readPhone()
      } while phoneCopyMovedAgain
      phoneRead = nil
    }
  }

  /// Asks the lane's computer. The read runs to its end even when the page
  /// closes, and a second one is asked for only when a command ended after the
  /// running one began. A failure is said only when the person asked, or when
  /// the page has nothing else to show.
  ///
  /// `afterChange`: a sheet or another screen changed the lane, so an answer
  /// that was asked for before now is too old. Returns whether the page shows
  /// an answer that was asked for since.
  @discardableResult
  func refresh(asked: Bool = false, afterChange: Bool = false) async -> Bool {
    let askedAt = tick()
    if afterChange { commandEndedAt = askedAt }
    var failure: (any Error)?
    if let running = remoteRead {
      failure = await running.task.value
      if commandEndedAt > running.startedAt { failure = await runningRead().value }
    } else {
      failure = await runningRead().value
    }
    let isRead = shownReadStartedAt > askedAt
    guard asked else { return isRead }
    if let failure {
      report(failure, as: "Couldn’t refresh the lane")
    } else if sync.supportsBranchDiff {
      // An edit to a file that was changed already does not move `branchKey`.
      await readBranchChanges()
    }
    return isRead
  }

  /// The read that runs now, or a new one.
  private func runningRead() -> Task<(any Error)?, Never> {
    if let remoteRead { return remoteRead.task }
    let startedAt = tick()
    let task = Task { await readComputer(startedAt: startedAt) }
    remoteRead = RemoteRead(startedAt: startedAt, task: task)
    return task
  }

  private func readComputer(startedAt: Int) async -> (any Error)? {
    defer { remoteRead = nil }
    do {
      let fresh = try await sync.refreshLaneDetail(laneId: laneId)
      edits.removeAll { edit in edit.endedAt.map { $0 < startedAt } ?? false }
      remoteShownAt = tick()
      shownReadStartedAt = startedAt
      lastRead = fresh
      redraw()
      if readError != nil { readError = nil }
      let pulls = try await sync.fetchPullRequestListItems(laneId: laneId)
      if pullRequests != pulls { pullRequests = pulls }
      return nil
    } catch is CancellationError {
      return nil
    } catch {
      if detail == nil { readError = SyncUserFacingError.message(for: error) }
      return error
    }
  }

  /// What the branch differs by changes with a commit or a changed file, and
  /// not when a file is only staged.
  var branchKey: String {
    let files = Set(((detail?.diffChanges?.staged ?? []) + (detail?.diffChanges?.unstaged ?? [])).map(\.path))
    let head = detail?.recentCommits.first { !$0.isPending }?.sha ?? ""
    return "\(head):\(files.sorted().joined(separator: "\n"))"
  }

  func readBranchChanges() async {
    do {
      let changes = try await sync.fetchBranchChanges(laneId: laneId)
      if branchChanges != changes { branchChanges = changes }
      if branchError != nil { branchError = nil }
    } catch {
      // A newer read replaced this one (`.task(id:)` cancels it); that is not a failure.
      if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled { return }
      if branchChanges == nil { branchError = error.localizedDescription }
    }
  }

  func readCommitFiles(sha: String) async throws {
    guard commitFiles[sha] == nil else { return }
    commitFiles[sha] = try await sync.listCommitFiles(laneId: laneId, commitSha: sha)
  }

  // MARK: Commands

  func perform(_ command: Command) {
    if let change = command.change {
      edits.append(Edit(id: command.id, change: change))
      redraw()
    }
    if let label = command.label { busyAction = label }
    var command = command
    command.project = sync.openProject
    queue.append(command)
    guard worker == nil else { return }
    worker = Task { await runQueue() }
  }

  /// A command goes to the project that is open when it is sent, and the queue
  /// can outlive the page: a lane id alone does not say whose lane it is. The id
  /// of another computer's lane does.
  private func reachesLane(_ command: Command) -> Bool {
    workParseRemoteLaneId(laneId) != nil || command.project.map(sync.isStillOpen) ?? true
  }

  private func runQueue() async {
    var refreshRoot: (@MainActor () async -> Void)?
    var projectIsOpen = true
    while !queue.isEmpty {
      let command = queue.removeFirst()
      do {
        guard reachesLane(command) else {
          throw NSError(domain: "ADE", code: 45, userInfo: [
            NSLocalizedDescriptionKey: "You opened another project before this could run.",
          ])
        }
        try await command.send()
        commandEndedAt = tick()
        if let index = edits.firstIndex(where: { $0.id == command.id }) { edits[index].endedAt = commandEndedAt }
        refreshRoot = command.refreshRoot ?? refreshRoot
      } catch {
        commandEndedAt = tick()
        takeBack(command, after: error)
      }
      projectIsOpen = reachesLane(command)
    }
    if !projectIsOpen {
      busyAction = nil
    } else if busyAction != nil {
      // Its row keeps its progress until the page shows what came of it.
      await refresh()
      busyAction = nil
    } else {
      Task { await refresh() }
    }
    worker = nil
    if let refreshRoot { Task { await refreshRoot() } }
    // Asked for while the page was read.
    if !queue.isEmpty { worker = Task { await runQueue() } }
  }

  /// A failed command is no longer drawn, and neither is what was asked for on
  /// top of it: a commit after a failed stage would hold the wrong files.
  private func takeBack(_ command: Command, after error: Error) {
    let next = queue.firstIndex { $0.change?.isAboutFiles != true } ?? queue.endIndex
    let dropped = [command] + queue[next...]
    queue.removeSubrange(next...)
    let ids = Set(dropped.map(\.id))
    edits.removeAll { ids.contains($0.id) }
    for command in dropped { command.undo?() }
    withAnimation(ADEMotion.quick(reduceMotion: UIAccessibility.isReduceMotionEnabled)) { redraw() }
    guard !(error is CancellationError) else { return }
    report(error, as: command.failure)
  }

  func commit(refreshRoot: @escaping @MainActor () async -> Void) {
    let message = commitMessage
    let amend = amendCommit
    let subject = message.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    commitMessage = ""
    amendCommit = false
    perform(Command(
      change: .commit(
        sha: GitCommitSummary.pendingPrefix + UUID().uuidString,
        subject: subject,
        amend: amend,
        headSha: detail?.recentCommits.first?.sha
      ),
      failure: amend ? "Couldn’t amend the commit" : "Couldn’t commit",
      refreshRoot: refreshRoot,
      undo: { [weak self] in self?.giveBack(message: message, amend: amend) },
      send: { [sync, laneId] in try await sync.commitLane(laneId: laneId, message: message, amend: amend) }
    ))
  }

  /// The message of a commit that was not made. It goes under anything typed
  /// since, and Amend then stays as it is set for that newer text.
  private func giveBack(message: String, amend: Bool) {
    if commitMessage.isEmpty {
      commitMessage = message
      amendCommit = amend
    } else if !message.isEmpty, commitMessage != message {
      commitMessage += "\n\n" + message
    }
  }

  func report(_ error: Error, as headline: String) {
    let message = SyncUserFacingError.message(for: error)
    ADEHaptics.error()
    if isGitHubAuthErrorMessage(message) || isGitHubAuthErrorMessage(error.localizedDescription) {
      authProblem = AuthProblem(message: message)
    } else {
      toast = ADEToastMessage(text: headline, kind: .failure, detail: message)
    }
  }
}
