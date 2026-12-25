import Foundation
import os

// Thread comments: the user's pending notes on parts of an agent reply.
//
// The host owns the list. This extension shows the user's own changes on top
// of it at once, keeps them in an outbox (`UserDefaults`) until the host
// answers, and retries them while the chat's own computer has a link. A retry
// never wakes a computer: only a Send does.

private let threadCommentLog = Logger(subsystem: "com.ade.sync", category: "thread-comments")

/// How one comment's own change is doing, for the comments sheet and the chip.
enum ThreadCommentSaveState: Equatable, Sendable {
  /// Waiting for the chat's computer to answer, after a try that got none.
  case syncing
  /// The computer refused the new comment. It stays here for Retry or Discard.
  case failed(String)
  /// The computer refused an edit or a delete: the comment is back as it was.
  case changeRefused(String)

  var isFailedCreate: Bool {
    if case .failed = self { return true }
    return false
  }
}

/// Where a chat's comments go: its computer and the project there. A pending
/// change is sent only while the phone routes the chat to the same place.
struct ThreadCommentRoute: Codable, Equatable, Sendable {
  var machineKey: String
  /// Empty for a chat with no project.
  var projectId: String

  init(_ key: ChatThreadKey) {
    machineKey = key.machineKey
    switch key.scope {
    case .personal: projectId = ""
    case .project(let id): projectId = id
    case .crossProject(let id, _): projectId = id
    }
  }
}

/// A comment made on this phone that the host has not confirmed.
struct LocalThreadComment: Codable, Equatable, Sendable {
  var comment: ChatThreadComment
  /// Changed here after it was made: the host's copy takes these fields.
  var bodyEdited = false
  var includeEdited = false
  /// Its create was sent at least once, so the host may have a copy.
  var attempted = false
  var failure: String? = nil
}

struct PendingHostThreadCommentChange: Codable, Equatable, Sendable {
  var commentId: String
  /// The client id the host has for the comment: a send names it to leave out a
  /// delete or untick, after a restart too.
  var clientId: String? = nil
  var body: String? = nil
  var includeInNextSend: Bool? = nil
  /// Body revision the owner saw when ticking a guest comment without editing its body.
  var expectedRevision: Int? = nil
  var deleted: Bool = false
  var version: Int = 1

  /// A change that keeps the comment from the next send.
  var takesOut: Bool { deleted || includeInNextSend == false }

  /// A tick made for text the guest's comment no longer has.
  func isStale(for host: ChatThreadComment) -> Bool {
    expectedRevision.map { $0 != host.bodyRevision } ?? false
  }

  func isApplied(to host: ChatThreadComment) -> Bool {
    !deleted
      && (body == nil || body == host.body)
      && (includeInNextSend == nil || includeInNextSend == host.includeInNextSend)
  }
}

/// The comments a send takes, as the user saw them at Send.
struct SendingThreadCommentsToken: Equatable, Sendable {
  let sessionId: String
  let token: UUID
  let comments: [ChatThreadComment]
}

/// Everything the phone knows about one chat's comments beside what it shows.
struct ThreadCommentOutboxSession {
  struct SendHide {
    var token: UUID
    var ids: Set<String>
    var clientIds: Set<String>

    func covers(_ comment: ChatThreadComment) -> Bool {
      ids.contains(comment.id) || comment.clientId.map(clientIds.contains) == true
    }
  }

  var route: ThreadCommentRoute?
  var host: [ChatThreadComment] = []
  var locals: [LocalThreadComment] = []
  /// Edits, ticks and deletes of the host's comments, by host id.
  var changes: [String: PendingHostThreadCommentChange] = [:]
  /// Client ids of comments deleted here whose copy the host may still have.
  var deletedClientIds: Set<String> = []
  /// Ids of comments whose last try got no answer.
  var retrying: Set<String> = []
  /// Why the host refused a change to one of its comments.
  var refusals: [String: String] = [:]
  var hides: [SendHide] = []
  /// Comment ids (local and host) with a call out now.
  var working: Set<String> = []
  var sweeping = false
  var tasks: [UUID: Task<Void, Never>] = [:]
  var retryTask: Task<Void, Never>?
  var retryAttempt = 0
  /// A send woke the chat's computer, and its list has not come since: `host`
  /// may miss a guest's edit or another device's send.
  var unreadSinceWake = false

  var hasUnsyncedWork: Bool {
    !changes.isEmpty || !deletedClientIds.isEmpty || locals.contains { $0.failure == nil }
  }
}

struct ThreadCommentOutboxState {
  var sessions: [String: ThreadCommentOutboxSession] = [:]
  /// `local:<clientId>` to the host id it was saved as, oldest first.
  var settledIds: [String: String] = [:]
  var settledOrder: [String] = []
}

private struct PersistedThreadCommentOutboxSession: Codable {
  var route: ThreadCommentRoute?
  var creates: [LocalThreadComment]
  var changes: [PendingHostThreadCommentChange]
  var deleteClientIds: [String]
}

private let threadCommentOutboxStorageKey = "ade.threadComments.pendingSync.v1"
private let threadCommentGoneMessage = "This comment was already sent or deleted."
private let threadCommentMissingMessage = "That comment no longer exists."
private let threadCommentRetryBackoffSeconds: [Double] = [1.5, 3.0, 6.0, 12.0, 20.0]

private let threadCommentTransientCodes: Set<String> = [
  "not_connected",
  "disconnected",
  "host_unavailable",
  "timeout",
  "command_timeout",
  "connection_lost_outcome_unknown",
  "restoration_missing",
]

/// A comment's note as the host stores it (`cleanThreadCommentBody` on the
/// host): line ends made `\n`, trimmed, capped in UTF-16 units. A send compares
/// the text the user saw with the host's, so both must be cleaned alike.
private func threadCommentCleanBody(_ body: String) -> String {
  let text = body
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard let end = text.utf16.index(text.startIndex, offsetBy: 4_000, limitedBy: text.endIndex), end < text.endIndex
  else { return text }
  // Never half of a surrogate pair.
  let cut = end.samePosition(in: text.unicodeScalars) ?? text.utf16.index(before: end)
  return String(text.unicodeScalars[..<cut]).trimmingCharacters(in: .whitespacesAndNewlines)
}

private func threadCommentNowISO() -> String {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter.string(from: Date())
}

private func threadCommentErrorIsGone(_ error: Error) -> Bool {
  let message = error.localizedDescription
  return message.contains(threadCommentGoneMessage) || message.contains(threadCommentMissingMessage)
}

/// A failure of the link, not an answer: the change stays and is tried again.
/// Typed checks first; the words only for errors that carry no code.
private func threadCommentIsTransientSyncError(_ error: Error) -> Bool {
  if error is CancellationError || error is QueuedRemoteCommandError { return true }
  if threadCommentErrorIsGone(error) { return false }
  if isSyncRequestTimeoutError(error) || isSyncWriteStillRunningError(error)
    || isSyncConnectionRetiredError(error) || isSyncHostUnavailableError(error) {
    return true
  }
  let nsError = error as NSError
  if nsError.domain == NSURLErrorDomain { return true }
  if let code = nsError.userInfo["ADEErrorCode"] as? String {
    return threadCommentTransientCodes.contains(code)
  }
  let lower = error.localizedDescription.lowercased()
  return [
    "timed out", "timeout", "not connected", "disconnected", "connection", "offline",
    "can't reach", "can’t reach", "unreachable", "socket", "relay", "network",
    "didn't hear back", "didn’t hear back", "fell behind",
  ].contains { lower.contains($0) }
}

private func threadCommentUserError(_ code: Int, _ message: String) -> NSError {
  NSError(domain: "ADE", code: code, userInfo: [NSLocalizedDescriptionKey: message])
}

extension SyncService {
  /// Whether this chat's host has thread comments: list, edit and delete ship
  /// together, so all three are required. An older brain omits the optional
  /// commands, and the phone then shows nothing new. Personal chats map to a
  /// `personalChats.` action no host registers, so they read false too.
  func supportsThreadComments(sessionId: String) -> Bool {
    ["chat.listThreadComments", "chat.updateThreadComment", "chat.deleteThreadComment"]
      .allSatisfy { supportsChatRemoteAction($0, sessionId: sessionId) }
  }

  /// Whether the phone can make a new comment on this chat. Separate from
  /// `supportsThreadComments`: a host may list and edit before it takes
  /// creates from a phone.
  func supportsCreatingThreadComments(sessionId: String) -> Bool {
    supportsThreadComments(sessionId: sessionId)
      && supportsChatRemoteAction("chat.createThreadComment", sessionId: sessionId)
  }

  // MARK: - Outbox

  private func threadCommentSession(_ sessionId: String) -> ThreadCommentOutboxSession {
    threadCommentOutbox.sessions[sessionId] ?? ThreadCommentOutboxSession()
  }

  private func mutateThreadCommentSession<Result>(
    _ sessionId: String,
    _ change: (inout ThreadCommentOutboxSession) -> Result
  ) -> Result {
    change(&threadCommentOutbox.sessions[sessionId, default: ThreadCommentOutboxSession()])
  }

  /// Changes the host's list as the phone knows it. Bumps the version, so a
  /// list request that started earlier cannot put older data back.
  private func mutateHostThreadComments(_ sessionId: String, _ change: (inout [ChatThreadComment]) -> Void) {
    mutateThreadCommentSession(sessionId) { change(&$0.host) }
    threadCommentsWriteVersion[sessionId, default: 0] += 1
  }

  /// Reads what the last run left unsent. Called once, when the service starts.
  func loadThreadCommentsOutbox() {
    guard let data = UserDefaults.standard.data(forKey: threadCommentOutboxStorageKey) else { return }
    do {
      let stored = try JSONDecoder().decode([String: PersistedThreadCommentOutboxSession].self, from: data)
      for (sessionId, entry) in stored {
        var session = ThreadCommentOutboxSession()
        session.route = entry.route
        session.locals = entry.creates
        session.changes = Dictionary(entry.changes.map { ($0.commentId, $0) }, uniquingKeysWith: { _, last in last })
        session.deletedClientIds = Set(entry.deleteClientIds)
        session.retrying = Set(entry.creates.map(\.comment.id)).union(session.changes.keys)
        threadCommentOutbox.sessions[sessionId] = session
        publishThreadComments(sessionId: sessionId)
      }
    } catch {
      threadCommentLog.error("outbox read failed: \(error.localizedDescription, privacy: .public)")
      CrashReporting.capture(error, context: ["area": "thread-comments.outbox-read"])
      UserDefaults.standard.removeObject(forKey: threadCommentOutboxStorageKey)
    }
  }

  private func persistThreadCommentsOutbox() {
    var out: [String: PersistedThreadCommentOutboxSession] = [:]
    for (sessionId, session) in threadCommentOutbox.sessions where !session.locals.isEmpty || session.hasUnsyncedWork {
      out[sessionId] = PersistedThreadCommentOutboxSession(
        route: session.route,
        creates: session.locals,
        changes: Array(session.changes.values),
        deleteClientIds: Array(session.deletedClientIds)
      )
    }
    guard !out.isEmpty else {
      UserDefaults.standard.removeObject(forKey: threadCommentOutboxStorageKey)
      return
    }
    do {
      UserDefaults.standard.set(try JSONEncoder().encode(out), forKey: threadCommentOutboxStorageKey)
    } catch {
      threadCommentLog.error("outbox write failed: \(error.localizedDescription, privacy: .public)")
    }
  }

  /// Forgets comments kept for chats of `machineKeys`, or for every chat when
  /// nil: a signed-out or unpaired computer's notes must not stay here.
  func forgetThreadComments(machineKeys: Set<String>? = nil) {
    for (sessionId, session) in threadCommentOutbox.sessions {
      if let machineKeys {
        guard let route = session.route, machineKeys.contains(route.machineKey) else { continue }
      }
      session.retryTask?.cancel()
      session.tasks.values.forEach { $0.cancel() }
      threadCommentOutbox.sessions.removeValue(forKey: sessionId)
      threadCommentsBySession.removeValue(forKey: sessionId)
      threadCommentSaveStatesBySession.removeValue(forKey: sessionId)
      threadCommentsWriteVersion[sessionId, default: 0] += 1
    }
    persistThreadCommentsOutbox()
  }

  /// The host's list with the user's own changes on it, sending ones included.
  private func effectiveThreadComments(sessionId: String) -> [ChatThreadComment] {
    guard let session = threadCommentOutbox.sessions[sessionId] else { return [] }
    let host = session.host.compactMap { comment -> ChatThreadComment? in
      if let clientId = comment.clientId, session.deletedClientIds.contains(clientId) { return nil }
      guard let change = session.changes[comment.id] else { return comment }
      if change.isStale(for: comment) { return comment }
      if change.deleted { return nil }
      var shown = comment
      if let body = change.body { shown.body = body }
      if let include = change.includeInNextSend { shown.includeInNextSend = include }
      return shown
    }
    return host + session.locals.map(\.comment)
  }

  private func publishThreadComments(sessionId: String) {
    let session = threadCommentSession(sessionId)
    let visible = effectiveThreadComments(sessionId: sessionId).filter { comment in
      !session.hides.contains { $0.covers(comment) }
    }
    var states: [String: ThreadCommentSaveState] = session.refusals.mapValues { .changeRefused($0) }
    for id in session.retrying { states[id] = .syncing }
    for local in session.locals {
      if let failure = local.failure { states[local.comment.id] = .failed(failure) }
    }
    publishIfChanged(\.threadCommentsBySession[sessionId], visible.isEmpty ? nil : visible)
    publishIfChanged(\.threadCommentSaveStatesBySession[sessionId], states.isEmpty ? nil : states)
  }

  private func saveAndPublishThreadComments(sessionId: String) {
    persistThreadCommentsOutbox()
    publishThreadComments(sessionId: sessionId)
  }

  // MARK: - Reads

  func threadComments(sessionId: String) -> [ChatThreadComment] {
    threadCommentsBySession[sessionId] ?? []
  }

  func threadCommentSaveStates(sessionId: String) -> [String: ThreadCommentSaveState] {
    threadCommentSaveStatesBySession[sessionId] ?? [:]
  }

  func resolveSettledThreadCommentId(_ commentId: String) -> String {
    threadCommentOutbox.settledIds[commentId] ?? commentId
  }

  /// What the user sees as going with the next send. One the host refused never does.
  func threadCommentsIntendedForSend(sessionId: String) -> [ChatThreadComment] {
    workSendableThreadComments(
      threadComments(sessionId: sessionId),
      states: threadCommentSaveStates(sessionId: sessionId)
    )
  }

  /// Guest comments the owner saw ticked at Send, each with the revision it has
  /// now. The text decides: an owner edit that landed keeps it, a guest's own
  /// edit meanwhile does not.
  func guestCommentsForNextSend(_ sending: SendingThreadCommentsToken) -> [ChatThreadCommentSelection] {
    let now = effectiveThreadCommentsById(sessionId: sending.sessionId)
    return sending.comments.compactMap { comment in
      guard comment.isFromGuest, let current = now[comment.id],
            current.includeInNextSend, current.body == comment.body
      else { return nil }
      return ChatThreadCommentSelection(id: current.id, revision: current.bodyRevision)
    }
  }

  /// Throws when a send must stop for the user: a guest's comment it takes no
  /// longer has the text the owner ticked, or nothing is left of a message made
  /// of comments alone. Runs right before the send, after everything it waits for.
  func confirmThreadCommentsForSend(_ sending: SendingThreadCommentsToken, hasOtherContent: Bool) throws {
    let now = effectiveThreadCommentsById(sessionId: sending.sessionId)
    // One that is gone was deleted meanwhile: there is nothing left to review.
    let guestCommentChanged = sending.comments.contains { comment in
      guard comment.isFromGuest, let current = now[comment.id] else { return false }
      return !current.includeInNextSend || current.body != comment.body
    }
    if guestCommentChanged {
      throw threadCommentUserError(
        48,
        "Not sent. A guest’s comment you ticked changed before your message went out. Review it and tap Send again."
      )
    }
    let goes = sending.comments.contains { now[resolveSettledThreadCommentId($0.id)]?.includeInNextSend == true }
    if !hasOtherContent && !goes {
      throw threadCommentUserError(49, "Not sent. Your comments were sent or removed on another device.")
    }
  }

  private func effectiveThreadCommentsById(sessionId: String) -> [String: ChatThreadComment] {
    Dictionary(effectiveThreadComments(sessionId: sessionId).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  }

  /// Client ids of comments the host must leave out of a send: not saved yet,
  /// refused, deleted or unticked here, or taken by another send.
  func threadCommentClientIdsToExclude(_ sending: SendingThreadCommentsToken) -> [String] {
    let session = threadCommentSession(sending.sessionId)
    var ids = session.deletedClientIds
    ids.formUnion(session.locals.compactMap(\.comment.clientId))
    ids.formUnion(session.changes.values.filter(\.takesOut).compactMap(\.clientId))
    ids.formUnion(session.host.filter { session.changes[$0.id]?.takesOut == true }.compactMap(\.clientId))
    for hide in session.hides where hide.token != sending.token {
      ids.formUnion(hide.clientIds)
      ids.formUnion(session.host.filter(hide.covers).compactMap(\.clientId))
    }
    return Array(ids)
  }

  func hasPendingThreadCommentSync(sessionId: String) -> Bool {
    let session = threadCommentSession(sessionId)
    return !session.tasks.isEmpty || session.hasUnsyncedWork
  }

  // MARK: - Send

  /// Takes `comments` off the composer and the sheet while a send carries them.
  func beginSendingThreadComments(sessionId: String, comments: [ChatThreadComment]) -> SendingThreadCommentsToken {
    let token = UUID()
    let ids = Set(comments.map(\.id)).union(comments.map { resolveSettledThreadCommentId($0.id) })
    mutateThreadCommentSession(sessionId) {
      $0.hides.append(.init(token: token, ids: ids, clientIds: Set(comments.compactMap(\.clientId))))
    }
    publishThreadComments(sessionId: sessionId)
    return SendingThreadCommentsToken(sessionId: sessionId, token: token, comments: comments)
  }

  /// The host has the message: its comments are gone from the list.
  func commitSendingThreadComments(_ handle: SendingThreadCommentsToken) {
    guard let hide = removeSendHide(handle) else { return }
    mutateHostThreadComments(handle.sessionId) { host in
      host.removeAll(where: hide.covers)
    }
    publishThreadComments(sessionId: handle.sessionId)
  }

  /// The send did not take them: they come back.
  func restoreSendingThreadComments(_ handle: SendingThreadCommentsToken) {
    guard removeSendHide(handle) != nil else { return }
    publishThreadComments(sessionId: handle.sessionId)
  }

  private func removeSendHide(_ handle: SendingThreadCommentsToken) -> ThreadCommentOutboxSession.SendHide? {
    mutateThreadCommentSession(handle.sessionId) { session in
      guard let index = session.hides.firstIndex(where: { $0.token == handle.token }) else { return nil }
      return session.hides.remove(at: index)
    }
  }

  /// Gets every pending change to the chat's computer before a send that
  /// carries comments, waking a resting DAEX Cloud computer as that send would.
  /// Throws when some could not get there: a send never drops a comment, or
  /// takes an old text, in silence.
  func flushThreadCommentsForSend(
    _ sending: SendingThreadCommentsToken,
    timeoutSeconds: TimeInterval = 12.0
  ) async throws {
    let sessionId = sending.sessionId
    let intendedIds = Set(sending.comments.map(\.id))
    // One the host refused since the tap is no longer pending, and still stops the send below.
    // A read that failed after the last wake is owed too.
    guard hasPendingThreadCommentSync(sessionId: sessionId)
      || threadCommentSession(sessionId).unreadSinceWake
      || threadCommentSession(sessionId).locals.contains(where: { intendedIds.contains($0.comment.id) })
    else { return }
    if let key = chatThreadKey(for: sessionId), savedCloudChatAccountKey(forThreadKey: key) != nil {
      // A deleted computer took its comments with it; its chat still queues the text.
      if cloudServerInstance(fleetKey: key.machineKey)?.isGone == true { return }
      await wakeSavedCloudChatComputer(key, reason: .userMessage)
      if savedCloudChatAccountKey(forThreadKey: key) != nil, let failure = cloudWakeFailure(fleetKey: key.machineKey) {
        throw threadCommentUserError(47, failure)
      }
    }
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    // Two passes: a try from before the link came back may still have to fail.
    for _ in 0..<2 {
      flushPendingThreadCommentSync(sessionId: sessionId, forSend: true)
      while true {
        let running = Array(threadCommentSession(sessionId).tasks.values)
        let remaining = deadline.timeIntervalSinceNow
        guard !running.isEmpty, remaining > 0 else { break }
        _ = await workAwaitWithDeadline(timeoutNanoseconds: UInt64(remaining * 1_000_000_000)) {
          for task in running { await task.value }
        }
      }
      guard threadCommentSession(sessionId).hasUnsyncedWork, deadline.timeIntervalSinceNow > 0 else { break }
    }
    // A delete or untick that is still out needs no wait when the host has a
    // client id for the comment: the send names it in
    // `excludeThreadCommentClientIds`. Any other change to a comment the host
    // would send must land first.
    let session = threadCommentSession(sessionId)
    let hasBlockingChange = session.changes.values.contains { change in
      let host = session.host.first { $0.id == change.commentId }
      // Before the host's list arrives (a restart), it may send the comment.
      let hostSends = host?.includeInNextSend ?? true
      if !change.takesOut && (change.includeInNextSend ?? hostSends) { return true }
      let hostClientId: String? = host.map(\.clientId) ?? change.clientId
      return hostSends && hostClientId == nil
    }
    if session.locals.contains(where: { intendedIds.contains($0.comment.id) }) || hasBlockingChange {
      throw threadCommentsUnsyncedError()
    }
    // Still no link: the send wakes it again, and reads the comments then.
    if let key = chatThreadKey(for: sessionId), savedCloudChatAccountKey(forThreadKey: key) != nil { return }
    try await readThreadCommentsAfterWake(sessionId: sessionId)
  }

  func noteThreadCommentsUnreadAfterWake(sessionId: String) {
    mutateThreadCommentSession(sessionId) { $0.unreadSinceWake = true }
  }

  /// A send that woke the chat's computer reads its comments before
  /// `confirmThreadCommentsForSend`, unless the computer's own list came first.
  /// The host skips a comment that changed without a word, so an unread list
  /// stops the send.
  func readThreadCommentsAfterWake(sessionId: String) async throws {
    // A live update or a save can overtake a read, and a chat snapshot can bring the list first.
    for _ in 0..<3 where threadCommentSession(sessionId).unreadSinceWake {
      do {
        try await refreshThreadComments(sessionId: sessionId)
      } catch {
        guard threadCommentSession(sessionId).unreadSinceWake else { return }
        threadCommentLog.error("read after wake failed: \(error.localizedDescription, privacy: .public)")
        CrashReporting.capture(error, context: ["area": "thread-comments.wake-read"])
        throw threadCommentsUnsyncedError()
      }
    }
    guard threadCommentSession(sessionId).unreadSinceWake else { return }
    threadCommentLog.error("read after wake showed no list session=\(sessionId, privacy: .public)")
    throw threadCommentsUnsyncedError()
  }

  private func threadCommentsUnsyncedError() -> NSError {
    threadCommentUserError(
      17,
      "Your comments couldn’t finish syncing to the chat’s computer yet, so nothing was sent. Try Send again in a moment."
    )
  }

  // MARK: - The host's list

  /// Lossy list decode: a comment with an anchor kind this build does not know
  /// is skipped instead of failing the whole list.
  func decodeThreadComments(_ raw: Any) -> [ChatThreadComment] {
    guard let items = raw as? [Any] else { return [] }
    return items.compactMap { try? decode($0, as: ChatThreadComment.self) }
  }

  /// A chat snapshot arrived: take its comment list (absent on an older host)
  /// and send what is still waiting, now that the chat's computer answers.
  func ingestThreadCommentSnapshot(_ comments: [ChatThreadComment]?, sessionId: String) {
    if let comments { applyHostThreadComments(comments, sessionId: sessionId) }
    flushPendingThreadCommentSync(sessionId: sessionId)
  }

  /// Replaces the host's list. The user's own changes stay on top of it.
  func applyHostThreadComments(_ comments: [ChatThreadComment], sessionId: String) {
    // The chat's computer answered on this route, so its changes go there.
    if let key = chatThreadKey(for: sessionId) {
      mutateThreadCommentSession(sessionId) { $0.route = ThreadCommentRoute(key) }
    }
    mutateHostThreadComments(sessionId) { $0 = comments }
    let hostById = Dictionary(comments.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let hostByClientId = Dictionary(
      comments.compactMap { comment in comment.clientId.map { ($0, comment) } },
      uniquingKeysWith: { first, _ in first }
    )
    mutateThreadCommentSession(sessionId) { session in
      session.unreadSinceWake = false
      for (commentId, change) in session.changes where !session.working.contains(commentId) {
        if let host = hostById[commentId], !change.isStale(for: host), !change.isApplied(to: host) {
          session.changes[commentId]?.clientId = host.clientId
          continue
        }
        // Applied already, stale guest tick, or sent or deleted elsewhere.
        session.changes.removeValue(forKey: commentId)
        session.retrying.remove(commentId)
      }
      session.refusals = session.refusals.filter { hostById[$0.key] != nil }
    }
    for local in threadCommentSession(sessionId).locals {
      guard let clientId = local.comment.clientId, let copy = hostByClientId[clientId] else { continue }
      settleLocalThreadComment(sessionId: sessionId, localId: local.comment.id, as: copy)
    }
    let deleted = threadCommentSession(sessionId).deletedClientIds
    if deleted.contains(where: { hostByClientId[$0] != nil }) {
      startDeletedThreadCommentSweep(sessionId: sessionId)
    }
    saveAndPublishThreadComments(sessionId: sessionId)
  }

  /// The host has this comment as `copy`: it takes the local one's place, with
  /// what the user changed since.
  private func settleLocalThreadComment(sessionId: String, localId: String, as copy: ChatThreadComment) {
    guard let local = dropLocalThreadComment(sessionId: sessionId, localId: localId) else { return }
    threadCommentOutbox.settledIds[localId] = copy.id
    threadCommentOutbox.settledOrder.append(localId)
    if threadCommentOutbox.settledOrder.count > 500 {
      threadCommentOutbox.settledIds.removeValue(forKey: threadCommentOutbox.settledOrder.removeFirst())
    }
    if !threadCommentSession(sessionId).host.contains(where: { $0.id == copy.id }) {
      mutateHostThreadComments(sessionId) { $0.append(copy) }
    }
    let body = local.bodyEdited && local.comment.body != copy.body ? local.comment.body : nil
    let include = local.includeEdited && local.comment.includeInNextSend != copy.includeInNextSend
      ? local.comment.includeInNextSend : nil
    guard body != nil || include != nil else { return }
    mutateThreadCommentSession(sessionId) {
      $0.changes[copy.id] = PendingHostThreadCommentChange(
        commentId: copy.id,
        // The host's own: a send can leave out only an id the host knows.
        clientId: copy.clientId,
        body: body,
        includeInNextSend: include
      )
    }
    startThreadCommentChange(sessionId: sessionId, commentId: copy.id)
  }

  @discardableResult
  private func dropLocalThreadComment(sessionId: String, localId: String) -> LocalThreadComment? {
    mutateThreadCommentSession(sessionId) { session in
      session.retrying.remove(localId)
      guard let index = session.locals.firstIndex(where: { $0.comment.id == localId }) else { return nil }
      return session.locals.remove(at: index)
    }
  }

  private func dropThreadCommentChange(sessionId: String, commentId: String) {
    mutateThreadCommentSession(sessionId) {
      $0.changes.removeValue(forKey: commentId)
      $0.retrying.remove(commentId)
    }
  }

  // MARK: - The user's changes

  /// Pins a new comment to a quote in an agent reply. It shows at once and is
  /// saved to the chat's computer in the background.
  func createThreadComment(
    sessionId: String,
    messageKey: String,
    messageExcerpt: String,
    quote: String,
    prefix: String,
    suffix: String,
    body: String,
    clientId: String
  ) async throws {
    guard supportsCreatingThreadComments(sessionId: sessionId) else {
      throw threadCommentUserError(15, "This computer’s \(Brand.name) cannot take comments from the phone. Update it to comment here.")
    }
    let text = threadCommentCleanBody(body)
    guard !text.isEmpty else { throw threadCommentUserError(16, "Write a comment first.") }
    let now = threadCommentNowISO()
    let localId = "local:\(clientId)"
    noteThreadCommentRoute(sessionId: sessionId)
    mutateThreadCommentSession(sessionId) { session in
      guard !session.locals.contains(where: { $0.comment.id == localId }) else { return }
      session.locals.append(LocalThreadComment(comment: ChatThreadComment(
        id: localId,
        sessionId: sessionId,
        messageKey: messageKey,
        messageExcerpt: messageExcerpt,
        anchor: .text(quote: quote, prefix: prefix, suffix: suffix),
        body: text,
        includeInNextSend: true,
        createdAt: now,
        updatedAt: now,
        clientId: clientId
      )))
    }
    saveAndPublishThreadComments(sessionId: sessionId)
    startThreadCommentCreate(sessionId: sessionId, localId: localId)
  }

  /// Edits a comment's note, its send-with-next-message flag, or both.
  func updateThreadComment(
    sessionId: String,
    commentId rawCommentId: String,
    body: String? = nil,
    includeInNextSend: Bool? = nil
  ) async throws {
    guard supportsThreadComments(sessionId: sessionId) else {
      throw threadCommentUserError(15, "This computer’s \(Brand.name) cannot edit comments. Update it to edit them here.")
    }
    let text = body.map(threadCommentCleanBody)
    if let text, text.isEmpty {
      throw threadCommentUserError(16, "A comment cannot be empty. Delete it instead.")
    }
    let commentId = resolveSettledThreadCommentId(rawCommentId)
    noteThreadCommentRoute(sessionId: sessionId)
    if commentId.hasPrefix("local:") {
      mutateThreadCommentSession(sessionId) { session in
        guard let index = session.locals.firstIndex(where: { $0.comment.id == commentId }) else { return }
        if let text {
          session.locals[index].comment.body = text
          session.locals[index].bodyEdited = true
        }
        if let includeInNextSend {
          session.locals[index].comment.includeInNextSend = includeInNextSend
          session.locals[index].includeEdited = true
        }
        session.locals[index].comment.updatedAt = threadCommentNowISO()
      }
      saveAndPublishThreadComments(sessionId: sessionId)
      startThreadCommentCreate(sessionId: sessionId, localId: commentId)
      return
    }
    mutateThreadCommentSession(sessionId) { session in
      guard let host = session.host.first(where: { $0.id == commentId }) else { return }
      var change = session.changes[commentId] ?? PendingHostThreadCommentChange(commentId: commentId, version: 0)
      change.clientId = host.clientId
      let isGuest = host.isFromGuest
      // As the host does: a guest's comment with new text waits for a new tick.
      let guestTextChanged = isGuest && text != nil && text != (change.body ?? host.body)
      if let text { change.body = text }
      if let include = includeInNextSend ?? (guestTextChanged ? false : nil) { change.includeInNextSend = include }
      // Pin the host revision when ticking a guest comment without editing its body.
      if isGuest && change.body == nil && change.includeInNextSend == true {
        if includeInNextSend == true || change.expectedRevision == nil {
          change.expectedRevision = host.bodyRevision
        }
      } else {
        change.expectedRevision = nil
      }
      change.deleted = false
      change.version += 1
      session.changes[commentId] = change
      session.refusals.removeValue(forKey: commentId)
    }
    saveAndPublishThreadComments(sessionId: sessionId)
    startThreadCommentChange(sessionId: sessionId, commentId: commentId)
  }

  /// Removes a comment, also one that is still saving or that the host refused.
  func deleteThreadComment(sessionId: String, commentId rawCommentId: String) async throws {
    guard supportsThreadComments(sessionId: sessionId) else {
      throw threadCommentUserError(15, "This computer’s \(Brand.name) cannot delete comments. Update it to delete them here.")
    }
    let commentId = resolveSettledThreadCommentId(rawCommentId)
    noteThreadCommentRoute(sessionId: sessionId)
    if commentId.hasPrefix("local:") {
      let local = dropLocalThreadComment(sessionId: sessionId, localId: commentId)
      if let local, local.attempted, let clientId = local.comment.clientId {
        mutateThreadCommentSession(sessionId) { _ = $0.deletedClientIds.insert(clientId) }
        startDeletedThreadCommentSweep(sessionId: sessionId)
      }
      saveAndPublishThreadComments(sessionId: sessionId)
      return
    }
    mutateThreadCommentSession(sessionId) { session in
      let clientId = session.host.first(where: { $0.id == commentId })?.clientId
        ?? session.changes[commentId]?.clientId
      let version = (session.changes[commentId]?.version ?? 0) + 1
      session.changes[commentId] = PendingHostThreadCommentChange(
        commentId: commentId,
        clientId: clientId,
        deleted: true,
        version: version
      )
      session.refusals.removeValue(forKey: commentId)
    }
    saveAndPublishThreadComments(sessionId: sessionId)
    startThreadCommentChange(sessionId: sessionId, commentId: commentId)
  }

  /// Saves a comment the host refused again.
  func retryFailedThreadComment(sessionId: String, commentId: String) {
    noteThreadCommentRoute(sessionId: sessionId)
    mutateThreadCommentSession(sessionId) { session in
      guard let index = session.locals.firstIndex(where: { $0.comment.id == commentId }) else { return }
      session.locals[index].failure = nil
      session.retrying.insert(commentId)
    }
    saveAndPublishThreadComments(sessionId: sessionId)
    startThreadCommentCreate(sessionId: sessionId, localId: commentId)
  }

  // MARK: - Talking to the host

  /// The user changed a comment in the open chat: its changes go where it goes.
  private func noteThreadCommentRoute(sessionId: String) {
    guard let key = chatThreadKey(for: sessionId) else { return }
    mutateThreadCommentSession(sessionId) { $0.route = ThreadCommentRoute(key) }
  }

  /// Whether a change may go out now: the chat still leads to the computer it
  /// was made for, and that computer has a link. Never wakes one.
  private func canSendThreadCommentChanges(sessionId: String, forSend: Bool = false) -> Bool {
    guard let route = threadCommentSession(sessionId).route,
          let key = chatThreadKey(for: sessionId), ThreadCommentRoute(key) == route,
          supportsThreadComments(sessionId: sessionId)
    else { return false }
    return forSend ? chatHostShowsLive(sessionId: sessionId) : chatHostHasLink(sessionId: sessionId)
  }

  private func sendThreadCommentCommand(_ name: String, sessionId: String, args: [String: Any]) async throws -> Any {
    let scope = chatCommandScope(for: sessionId)
    let action = chatActionName("chat.\(name)", sessionId: sessionId)
    var payload = args
    payload["sessionId"] = sessionId
    let response = try await sendCommand(
      action: action,
      args: payload,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false
    )
    if let queued = response as? [String: Any], queued["queued"] as? Bool == true {
      throw QueuedRemoteCommandError(action: action)
    }
    return response
  }

  /// Runs `operation` for `commentId`, at most one at a time for each comment.
  /// With no link the change waits: the next snapshot or Send picks it up.
  private func runThreadCommentTask(
    sessionId: String,
    commentId: String,
    forSend: Bool,
    operation: @escaping @MainActor (SyncService) async -> Void
  ) {
    guard !threadCommentSession(sessionId).working.contains(commentId) else { return }
    guard canSendThreadCommentChanges(sessionId: sessionId, forSend: forSend) else {
      mutateThreadCommentSession(sessionId) { _ = $0.retrying.insert(commentId) }
      publishThreadComments(sessionId: sessionId)
      return
    }
    mutateThreadCommentSession(sessionId) { _ = $0.working.insert(commentId) }
    trackThreadCommentTask(sessionId: sessionId) { service in
      await operation(service)
      service.mutateThreadCommentSession(sessionId) { _ = $0.working.remove(commentId) }
    }
  }

  private func trackThreadCommentTask(
    sessionId: String,
    operation: @escaping @MainActor (SyncService) async -> Void
  ) {
    let taskId = UUID()
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await operation(self)
      // The chat was forgotten meanwhile (sign-out): nothing to clear.
      if self.threadCommentOutbox.sessions[sessionId] != nil {
        self.mutateThreadCommentSession(sessionId) { _ = $0.tasks.removeValue(forKey: taskId) }
      }
    }
    mutateThreadCommentSession(sessionId) { $0.tasks[taskId] = task }
  }

  private func startThreadCommentCreate(sessionId: String, localId: String, forSend: Bool = false) {
    guard let pending = threadCommentSession(sessionId).locals.first(where: { $0.comment.id == localId }),
          pending.failure == nil
    else { return }
    runThreadCommentTask(sessionId: sessionId, commentId: localId, forSend: forSend) { service in
      guard let local = service.threadCommentSession(sessionId).locals.first(where: { $0.comment.id == localId })?.comment,
            let clientId = local.clientId,
            case .text(let quote, let prefix, let suffix) = local.anchor
      else { return }
      service.mutateThreadCommentSession(sessionId) { session in
        guard let index = session.locals.firstIndex(where: { $0.comment.id == localId }) else { return }
        session.locals[index].attempted = true
      }
      service.persistThreadCommentsOutbox()
      do {
        // The client id makes a repeat safe: the host answers with the copy it has.
        let response = try await service.sendThreadCommentCommand("createThreadComment", sessionId: sessionId, args: [
          "messageKey": local.messageKey,
          "messageExcerpt": local.messageExcerpt,
          "anchor": ["kind": "text", "quote": quote, "prefix": prefix, "suffix": suffix],
          "body": local.body,
          "clientId": clientId,
        ])
        guard !Task.isCancelled else { return }
        let created = try service.decode(response, as: ChatThreadComment.self)
        ProductAnalytics.shared.captureFeature(.threadComment, outcome: .completed)
        service.mutateThreadCommentSession(sessionId) { $0.retryAttempt = 0 }
        // Absent when the host's own update brought it first, or when it was
        // deleted here; only a delete leaves its id behind, for the sweep.
        service.settleLocalThreadComment(sessionId: sessionId, localId: localId, as: created)
        service.saveAndPublishThreadComments(sessionId: sessionId)
        if service.threadCommentSession(sessionId).deletedClientIds.contains(clientId) {
          service.startDeletedThreadCommentSweep(sessionId: sessionId)
        }
      } catch {
        guard !Task.isCancelled else { return }
        service.threadCommentCreateFailed(error, sessionId: sessionId, localId: localId)
      }
    }
  }

  private func threadCommentCreateFailed(_ error: Error, sessionId: String, localId: String) {
    if threadCommentIsTransientSyncError(error) {
      mutateThreadCommentSession(sessionId) { session in
        if session.locals.contains(where: { $0.comment.id == localId }) { session.retrying.insert(localId) }
      }
      saveAndPublishThreadComments(sessionId: sessionId)
      scheduleThreadCommentRetry(sessionId: sessionId)
      return
    }
    if threadCommentErrorIsGone(error) {
      // An earlier try landed, and a send or a delete took it since.
      dropLocalThreadComment(sessionId: sessionId, localId: localId)
      saveAndPublishThreadComments(sessionId: sessionId)
      return
    }
    logThreadCommentRefusal(error, action: "create", sessionId: sessionId)
    mutateThreadCommentSession(sessionId) { session in
      session.retrying.remove(localId)
      guard let index = session.locals.firstIndex(where: { $0.comment.id == localId }) else { return }
      session.locals[index].failure = error.localizedDescription
    }
    saveAndPublishThreadComments(sessionId: sessionId)
  }

  /// Sends one comment's latest edit, tick or delete until the host has it.
  private func startThreadCommentChange(sessionId: String, commentId: String, forSend: Bool = false) {
    runThreadCommentTask(sessionId: sessionId, commentId: commentId, forSend: forSend) { service in
      while let change = service.threadCommentSession(sessionId).changes[commentId] {
        do {
          if change.deleted {
            _ = try await service.sendThreadCommentCommand(
              "deleteThreadComment", sessionId: sessionId, args: ["commentId": commentId]
            )
            guard !Task.isCancelled else { return }
            service.mutateHostThreadComments(sessionId) { $0.removeAll { $0.id == commentId } }
          } else {
            var args: [String: Any] = ["commentId": commentId]
            if let body = change.body { args["body"] = body }
            if let include = change.includeInNextSend { args["includeInNextSend"] = include }
            if let expectedRevision = change.expectedRevision { args["expectedRevision"] = expectedRevision }
            let response = try await service.sendThreadCommentCommand("updateThreadComment", sessionId: sessionId, args: args)
            guard !Task.isCancelled else { return }
            let updated = try service.decode(response, as: ChatThreadComment.self)
            service.mutateHostThreadComments(sessionId) { host in
              if let index = host.firstIndex(where: { $0.id == updated.id }) { host[index] = updated }
            }
          }
          service.mutateThreadCommentSession(sessionId) { $0.retryAttempt = 0 }
        } catch {
          guard !Task.isCancelled else { return }
          if threadCommentIsTransientSyncError(error) {
            service.mutateThreadCommentSession(sessionId) { _ = $0.retrying.insert(commentId) }
            service.saveAndPublishThreadComments(sessionId: sessionId)
            service.scheduleThreadCommentRetry(sessionId: sessionId)
            return
          }
          if threadCommentErrorIsGone(error) {
            service.mutateHostThreadComments(sessionId) { $0.removeAll { $0.id == commentId } }
            service.dropThreadCommentChange(sessionId: sessionId, commentId: commentId)
          } else if service.threadCommentSession(sessionId).changes[commentId]?.version == change.version {
            service.logThreadCommentRefusal(error, action: change.deleted ? "delete" : "update", sessionId: sessionId)
            service.mutateThreadCommentSession(sessionId) { $0.refusals[commentId] = error.localizedDescription }
            if service.chatHostShowsLive(sessionId: sessionId) {
              Task { @MainActor [weak service] in
                try? await service?.refreshThreadComments(sessionId: sessionId, retryOnChange: true)
              }
            }
          }
        }
        // Changed again while the call was out: the newer change goes next.
        if service.threadCommentSession(sessionId).changes[commentId]?.version == change.version {
          service.dropThreadCommentChange(sessionId: sessionId, commentId: commentId)
        }
        service.saveAndPublishThreadComments(sessionId: sessionId)
      }
    }
  }

  /// Deletes the host's copies of comments deleted here before they were saved.
  private func startDeletedThreadCommentSweep(sessionId: String, forSend: Bool = false) {
    let session = threadCommentSession(sessionId)
    guard !session.sweeping, !session.deletedClientIds.isEmpty,
          canSendThreadCommentChanges(sessionId: sessionId, forSend: forSend)
    else { return }
    mutateThreadCommentSession(sessionId) { $0.sweeping = true }
    trackThreadCommentTask(sessionId: sessionId) { service in
      let session = service.threadCommentSession(sessionId)
      let targets = session.deletedClientIds
      // A create that is out while the list is read may land after it.
      let creating = targets.filter { session.working.contains("local:\($0)") }
      var settled: Set<String> = []
      var linkFailed = false
      do {
        let response = try await service.sendThreadCommentCommand("listThreadComments", sessionId: sessionId, args: [:])
        let copies = service.decodeThreadComments(response).filter { $0.clientId.map(targets.contains) ?? false }
        for copy in copies {
          do {
            _ = try await service.sendThreadCommentCommand(
              "deleteThreadComment", sessionId: sessionId, args: ["commentId": copy.id]
            )
          } catch where threadCommentErrorIsGone(error) {}
          if let clientId = copy.clientId { settled.insert(clientId) }
          service.mutateHostThreadComments(sessionId) { $0.removeAll { $0.id == copy.id } }
        }
        // Not listed: never landed, unless its create was out.
        settled.formUnion(targets.subtracting(creating))
      } catch where threadCommentIsTransientSyncError(error) {
        linkFailed = true
        if !Task.isCancelled { service.scheduleThreadCommentRetry(sessionId: sessionId) }
      } catch {
        // Refused: give up, and the copy shows again if the host lists it.
        service.logThreadCommentRefusal(error, action: "sweep", sessionId: sessionId)
        settled = targets
      }
      guard !Task.isCancelled else { return }
      service.mutateThreadCommentSession(sessionId) {
        $0.deletedClientIds.subtract(settled)
        $0.sweeping = false
      }
      service.saveAndPublishThreadComments(sessionId: sessionId)
      // Deleted, or created, while this one ran. A create still out starts it when it ends.
      let left = service.threadCommentSession(sessionId)
      if !linkFailed, left.deletedClientIds.contains(where: { !left.working.contains("local:\($0)") }) {
        service.startDeletedThreadCommentSweep(sessionId: sessionId)
      }
    }
  }

  private func logThreadCommentRefusal(_ error: Error, action: String, sessionId: String) {
    let code = (error as NSError).userInfo["ADEErrorCode"] as? String ?? "\((error as NSError).code)"
    threadCommentLog.error("\(action, privacy: .public) refused session=\(sessionId, privacy: .public) code=\(code, privacy: .public)")
  }

  private func scheduleThreadCommentRetry(sessionId: String) {
    let session = threadCommentSession(sessionId)
    guard session.retryTask == nil else { return }
    let delay = threadCommentRetryBackoffSeconds[min(session.retryAttempt, threadCommentRetryBackoffSeconds.count - 1)]
    let task = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard let self, !Task.isCancelled else { return }
      self.mutateThreadCommentSession(sessionId) { $0.retryTask = nil }
      self.startPendingThreadCommentWork(sessionId: sessionId, forSend: false)
    }
    mutateThreadCommentSession(sessionId) {
      $0.retryAttempt += 1
      $0.retryTask = task
    }
  }

  /// Sends everything that waits in this chat now: the link is back, or the
  /// user pressed Send. The backoff starts over.
  func flushPendingThreadCommentSync(sessionId: String, forSend: Bool = false) {
    guard threadCommentSession(sessionId).hasUnsyncedWork,
          canSendThreadCommentChanges(sessionId: sessionId, forSend: forSend)
    else { return }
    mutateThreadCommentSession(sessionId) {
      $0.retryTask?.cancel()
      $0.retryTask = nil
      $0.retryAttempt = 0
    }
    startPendingThreadCommentWork(sessionId: sessionId, forSend: forSend)
  }

  private func startPendingThreadCommentWork(sessionId: String, forSend: Bool) {
    let session = threadCommentSession(sessionId)
    for local in session.locals {
      startThreadCommentCreate(sessionId: sessionId, localId: local.comment.id, forSend: forSend)
    }
    for commentId in session.changes.keys {
      startThreadCommentChange(sessionId: sessionId, commentId: commentId, forSend: forSend)
    }
    startDeletedThreadCommentSweep(sessionId: sessionId, forSend: forSend)
  }

  /// The live list update can precede the subscription after a wake. Read
  /// what the host kept, including comments restored by cancelling a steer.
  func reconcileThreadComments(for thread: ChatThreadKey, after delivery: SyncChatMessageDelivery) {
    switch delivery {
    case .sent, .queued(steerId: .some): break
    case .heldByServer, .dropped, .queued(steerId: nil): return
    }
    let sessionId = thread.sessionId
    guard chatThreadKey(for: sessionId) == thread else { return }
    // A reconnect read may still be returning the list from before the send.
    threadCommentsWriteVersion[sessionId, default: 0] += 1
    Task { @MainActor [weak self] in
      guard let self, self.chatThreadKey(for: sessionId) == thread,
            self.chatHostShowsLive(sessionId: sessionId) else { return }
      do {
        try await self.refreshThreadComments(sessionId: sessionId, retryOnChange: true)
      } catch {
        CrashReporting.capture(error, context: ["area": "thread-comments.send-refresh"])
      }
    }
  }

  /// True when the host's list was read and shown.
  @discardableResult
  func refreshThreadComments(sessionId: String, retryOnChange: Bool = false) async throws -> Bool {
    guard supportsThreadComments(sessionId: sessionId) else { return false }
    let thread = chatThreadKey(for: sessionId)
    let startedAt = threadCommentsWriteVersion[sessionId, default: 0]
    let response = try await sendThreadCommentCommand("listThreadComments", sessionId: sessionId, args: [:])
    guard chatThreadKey(for: sessionId) == thread, response is [Any] else { return false }
    // A live update or local save won the race. A save may have appended
    // to the pre-send list, so check once more without dropping the save.
    guard threadCommentsWriteVersion[sessionId, default: 0] == startedAt else {
      if retryOnChange, !threadComments(sessionId: sessionId).isEmpty {
        return try await refreshThreadComments(sessionId: sessionId)
      }
      return false
    }
    applyHostThreadComments(decodeThreadComments(response), sessionId: sessionId)
    return true
  }
}
