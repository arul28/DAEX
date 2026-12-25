import Foundation

// Thread comments: the user's pending notes on parts of an agent reply.
//
// The host owns canonical storage, while this extension maintains an optimistic
// overlay + durable outbox so creating, editing, toggling, and deleting
// comments all land at 0ms on screen, never snap back on out-of-order
// `session_meta_updated` events, auto-retry with backoff on weak cellular
// connections, survive app backgrounding/restarts (`UserDefaults`), and flush
// cleanly before Send so comments are never silently dropped.

struct PendingHostThreadCommentChange: Codable, Equatable, Sendable {
  var commentId: String
  var body: String? = nil
  var includeInNextSend: Bool? = nil
  var deleted: Bool = false
  var version: Int = 1
  var retrying: Bool = false
}

struct PendingLocalThreadCommentDirtyFields: Equatable, Sendable {
  var body: String? = nil
  var includeInNextSend: Bool? = nil
}

struct SendingHiddenThreadCommentsEntry: Equatable, Sendable {
  var token: UUID
  var ids: Set<String>
  var clientIds: Set<String>
}

struct SendingThreadCommentsToken: Equatable, Sendable {
  let sessionId: String
  let token: UUID
}

private struct PersistedThreadCommentOutboxSession: Codable {
  var creates: [ChatThreadComment]? = nil
  var changes: [PendingHostThreadCommentChange]? = nil
  var deleteClientIds: [String]? = nil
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
  "connection_lost_outcome_unknown",
  "restoration_missing",
]

private let threadCommentPermanentCodes: Set<String> = [
  "unsupported_action",
  "unknown_action",
  "command_rejected",
]

private let threadCommentISOFormatter: ISO8601DateFormatter = {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter
}()

private func threadCommentNowISO() -> String {
  threadCommentISOFormatter.string(from: Date())
}

private func threadCommentErrorIsGone(_ error: Error) -> Bool {
  let message = error.localizedDescription
  return message.contains(threadCommentGoneMessage) || message.contains(threadCommentMissingMessage)
}

private func threadCommentIsTransientSyncError(_ error: Error) -> Bool {
  if error is CancellationError { return false }
  if error is QueuedRemoteCommandError { return true }
  if threadCommentErrorIsGone(error) { return false }
  let nsError = error as NSError
  if nsError.domain == NSURLErrorDomain { return true }
  if let code = nsError.userInfo["ADEErrorCode"] as? String {
    if threadCommentTransientCodes.contains(code) { return true }
    if threadCommentPermanentCodes.contains(code) { return false }
  }
  let lower = error.localizedDescription.lowercased()
  if lower.isEmpty { return true }
  let transientMarkers = [
    "timed out",
    "timeout",
    "not connected",
    "disconnected",
    "connection",
    "offline",
    "can't reach",
    "can’t reach",
    "unreachable",
    "socket",
    "relay",
    "network",
    "didn't hear back",
    "didn’t hear back",
    "fell behind",
  ]
  return transientMarkers.contains { lower.contains($0) }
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

  // MARK: - Outbox persistence & projection

  func ensureThreadCommentsOutboxHydrated() {
    guard !threadCommentsOutboxHydrated else { return }
    threadCommentsOutboxHydrated = true
    guard let data = UserDefaults.standard.data(forKey: threadCommentOutboxStorageKey),
          let decoded = try? JSONDecoder().decode([String: PersistedThreadCommentOutboxSession].self, from: data)
    else { return }
    for (sessionId, entry) in decoded {
      if let creates = entry.creates, !creates.isEmpty {
        var existing = localThreadCommentsBySession[sessionId] ?? []
        let seen = Set(existing.map(\.id))
        for comment in creates where !seen.contains(comment.id) {
          existing.append(comment)
          retryingLocalThreadCommentIds.insert(comment.id)
          if let clientId = comment.clientId {
            attemptedLocalThreadCommentClientIds.insert(clientId)
          }
        }
        localThreadCommentsBySession[sessionId] = existing
      }
      if let changes = entry.changes, !changes.isEmpty {
        var map = pendingHostThreadCommentChangesBySession[sessionId] ?? [:]
        for var change in changes where map[change.commentId] == nil {
          change.retrying = true
          map[change.commentId] = change
        }
        pendingHostThreadCommentChangesBySession[sessionId] = map
      }
      if let deletes = entry.deleteClientIds, !deletes.isEmpty {
        var set = pendingDeleteThreadCommentClientIdsBySession[sessionId] ?? []
        set.formUnion(deletes)
        pendingDeleteThreadCommentClientIdsBySession[sessionId] = set
      }
      rebuildThreadComments(sessionId: sessionId)
    }
  }

  private func persistThreadCommentsOutbox() {
    let sessions = Set(localThreadCommentsBySession.keys)
      .union(pendingHostThreadCommentChangesBySession.keys)
      .union(pendingDeleteThreadCommentClientIdsBySession.keys)
    var out: [String: PersistedThreadCommentOutboxSession] = [:]
    for sessionId in sessions {
      let creates = (localThreadCommentsBySession[sessionId] ?? []).filter {
        failedLocalThreadCommentErrors[$0.id] == nil
      }
      let changes = Array((pendingHostThreadCommentChangesBySession[sessionId] ?? [:]).values)
      let deletes = Array(pendingDeleteThreadCommentClientIdsBySession[sessionId] ?? [])
      guard !creates.isEmpty || !changes.isEmpty || !deletes.isEmpty else { continue }
      out[sessionId] = PersistedThreadCommentOutboxSession(
        creates: creates.isEmpty ? nil : creates,
        changes: changes.isEmpty ? nil : changes,
        deleteClientIds: deletes.isEmpty ? nil : deletes
      )
    }
    if out.isEmpty {
      UserDefaults.standard.removeObject(forKey: threadCommentOutboxStorageKey)
    } else if let data = try? JSONEncoder().encode(out) {
      UserDefaults.standard.set(data, forKey: threadCommentOutboxStorageKey)
    }
  }

  private func effectiveThreadComments(sessionId: String) -> [ChatThreadComment] {
    ensureThreadCommentsOutboxHydrated()
    let locals = localThreadCommentsBySession[sessionId] ?? []
    let pendingChanges = pendingHostThreadCommentChangesBySession[sessionId] ?? [:]
    let pendingDeletes = pendingDeleteThreadCommentClientIdsBySession[sessionId] ?? []

    var shadowedClientIds = pendingDeletes
    for local in locals {
      if let cid = local.clientId,
         retryingLocalThreadCommentIds.contains(local.id) || activeLocalThreadCommentWorkerIds.contains(local.id) {
        shadowedClientIds.insert(cid)
      }
    }

    var host = hostThreadCommentsBySession[sessionId] ?? []
    if !shadowedClientIds.isEmpty {
      host = host.filter { comment in
        guard let cid = comment.clientId else { return true }
        return !shadowedClientIds.contains(cid)
      }
    }
    if !pendingChanges.isEmpty {
      var overlaid: [ChatThreadComment] = []
      overlaid.reserveCapacity(host.count)
      for var comment in host {
        if let change = pendingChanges[comment.id] {
          if change.deleted { continue }
          if let body = change.body { comment.body = body }
          if let include = change.includeInNextSend { comment.includeInNextSend = include }
        }
        overlaid.append(comment)
      }
      host = overlaid
    }
    return locals.isEmpty ? host : (host + locals)
  }

  func rebuildThreadComments(sessionId: String) {
    let effective = effectiveThreadComments(sessionId: sessionId)
    let visible: [ChatThreadComment]
    if let hides = sendingHiddenThreadCommentsBySession[sessionId], !hides.isEmpty {
      visible = effective.filter { comment in
        for entry in hides {
          if entry.ids.contains(comment.id) { return false }
          if let cid = comment.clientId, entry.clientIds.contains(cid) { return false }
        }
        return true
      }
    } else {
      visible = effective
    }
    if visible.isEmpty {
      if threadCommentsBySession[sessionId] != nil {
        threadCommentsBySession.removeValue(forKey: sessionId)
      }
    } else if threadCommentsBySession[sessionId] != visible {
      threadCommentsBySession[sessionId] = visible
    }
    threadCommentsWriteVersion[sessionId, default: 0] += 1
  }

  func resolveSettledThreadCommentId(_ commentId: String) -> String {
    settledLocalThreadCommentIds[commentId] ?? commentId
  }

  func threadCommentIsSyncing(sessionId: String, commentId: String) -> Bool {
    if retryingLocalThreadCommentIds.contains(commentId) { return true }
    return pendingHostThreadCommentChangesBySession[sessionId]?[commentId]?.retrying == true
  }

  func threadCommentSaveError(commentId: String) -> String? {
    failedLocalThreadCommentErrors[commentId]
  }

  func threadComments(sessionId: String) -> [ChatThreadComment] {
    ensureThreadCommentsOutboxHydrated()
    return threadCommentsBySession[sessionId] ?? []
  }

  /// Comments intended for the next send (host + in-flight/retrying local creates,
  /// excluding permanently rejected local comments).
  func threadCommentsIntendedForSend(sessionId: String) -> [ChatThreadComment] {
    threadComments(sessionId: sessionId).filter { comment in
      comment.includeInNextSend && failedLocalThreadCommentErrors[comment.id] == nil
    }
  }

  /// Guest comments ticked by the owner, paired with their seen revision.
  func guestCommentsForNextSend(sessionId: String) -> [ChatThreadCommentSelection] {
    effectiveThreadComments(sessionId: sessionId).compactMap { comment in
      guard comment.includeInNextSend, comment.author?.kind == "guest" else { return nil }
      return ChatThreadCommentSelection(id: comment.id, revision: max(0, comment.revision ?? 0))
    }
  }

  /// Client ids of unsynced, permanently failed, or locally deleted comments that
  /// must never ride a send on the host.
  func threadCommentClientIdsToExclude(sessionId: String) -> [String] {
    ensureThreadCommentsOutboxHydrated()
    var ids = pendingDeleteThreadCommentClientIdsBySession[sessionId] ?? []
    for local in localThreadCommentsBySession[sessionId] ?? [] {
      if let cid = local.clientId { ids.insert(cid) }
    }
    return Array(ids)
  }

  func hasPendingThreadCommentSync(sessionId: String) -> Bool {
    ensureThreadCommentsOutboxHydrated()
    if !(threadCommentMutationTasksBySession[sessionId]?.isEmpty ?? true) { return true }
    if !(pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty ?? true) { return true }
    if !(pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty ?? true) { return true }
    if (localThreadCommentsBySession[sessionId] ?? []).contains(where: { failedLocalThreadCommentErrors[$0.id] == nil }) {
      return true
    }
    return false
  }

  func hasUnsyncedThreadCommentsForSend(sessionId: String, intended: [ChatThreadComment]) -> Bool {
    if !(pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty ?? true) { return true }
    if !(pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty ?? true) { return true }
    let remainingLocalIds = Set((localThreadCommentsBySession[sessionId] ?? []).map(\.id))
    return intended.contains { remainingLocalIds.contains($0.id) }
  }

  // MARK: - Optimistic send hiding

  func beginSendingThreadComments(sessionId: String, comments: [ChatThreadComment]) -> SendingThreadCommentsToken {
    let token = UUID()
    var ids = Set<String>()
    var clientIds = Set<String>()
    for comment in comments {
      ids.insert(comment.id)
      let settled = resolveSettledThreadCommentId(comment.id)
      if settled != comment.id { ids.insert(settled) }
      if let cid = comment.clientId { clientIds.insert(cid) }
    }
    if !ids.isEmpty || !clientIds.isEmpty {
      var list = sendingHiddenThreadCommentsBySession[sessionId] ?? []
      list.append(SendingHiddenThreadCommentsEntry(token: token, ids: ids, clientIds: clientIds))
      sendingHiddenThreadCommentsBySession[sessionId] = list
      rebuildThreadComments(sessionId: sessionId)
    }
    return SendingThreadCommentsToken(sessionId: sessionId, token: token)
  }

  func commitSendingThreadComments(_ handle: SendingThreadCommentsToken) {
    let sessionId = handle.sessionId
    guard var list = sendingHiddenThreadCommentsBySession[sessionId],
          let idx = list.firstIndex(where: { $0.token == handle.token })
    else { return }
    let entry = list.remove(at: idx)
    if list.isEmpty { sendingHiddenThreadCommentsBySession.removeValue(forKey: sessionId) }
    else { sendingHiddenThreadCommentsBySession[sessionId] = list }
    if var host = hostThreadCommentsBySession[sessionId] {
      host.removeAll { comment in
        entry.ids.contains(comment.id)
          || (comment.clientId.map { entry.clientIds.contains($0) } ?? false)
      }
      hostThreadCommentsBySession[sessionId] = host
    }
    rebuildThreadComments(sessionId: sessionId)
  }

  func restoreSendingThreadComments(_ handle: SendingThreadCommentsToken) {
    let sessionId = handle.sessionId
    guard var list = sendingHiddenThreadCommentsBySession[sessionId],
          let idx = list.firstIndex(where: { $0.token == handle.token })
    else { return }
    list.remove(at: idx)
    if list.isEmpty { sendingHiddenThreadCommentsBySession.removeValue(forKey: sessionId) }
    else { sendingHiddenThreadCommentsBySession[sessionId] = list }
    rebuildThreadComments(sessionId: sessionId)
  }

  // MARK: - Host snapshot ingest

  /// Lossy list decode: a comment with an anchor kind this build does not know
  /// is skipped instead of failing the whole list.
  func decodeThreadComments(_ raw: Any) -> [ChatThreadComment] {
    guard let items = raw as? [Any] else { return [] }
    return items.compactMap { try? decode($0, as: ChatThreadComment.self) }
  }

  func setThreadComments(_ comments: [ChatThreadComment], sessionId: String) {
    applyHostThreadComments(comments, sessionId: sessionId)
  }

  /// Replaces the host baseline while preserving any in-flight or retrying local
  /// creates/edits/toggles/deletes so out-of-order events never snap UI back.
  func applyHostThreadComments(_ comments: [ChatThreadComment], sessionId: String) {
    ensureThreadCommentsOutboxHydrated()
    hostThreadCommentsBySession[sessionId] = comments

    // Prune settled pending host changes when no worker is running for them.
    if var changes = pendingHostThreadCommentChangesBySession[sessionId], !changes.isEmpty {
      let hostById = Dictionary(uniqueKeysWithValues: comments.map { ($0.id, $0) })
      var pruned = false
      for (commentId, change) in changes {
        let workerKey = "\(sessionId)\0\(commentId)"
        guard !activeHostThreadCommentWorkerKeys.contains(workerKey) else { continue }
        guard let hostComment = hostById[commentId] else {
          changes.removeValue(forKey: commentId)
          pruned = true
          continue
        }
        if !change.deleted,
           (change.body == nil || change.body == hostComment.body),
           (change.includeInNextSend == nil || change.includeInNextSend == hostComment.includeInNextSend) {
          changes.removeValue(forKey: commentId)
          pruned = true
        }
      }
      if changes.isEmpty { pendingHostThreadCommentChangesBySession.removeValue(forKey: sessionId) }
      else { pendingHostThreadCommentChangesBySession[sessionId] = changes }
      if pruned { persistThreadCommentsOutbox() }
    }

    // Drop local comments that have already landed on the host (matched by clientId).
    if var locals = localThreadCommentsBySession[sessionId], !locals.isEmpty {
      let hostByClientId: [String: ChatThreadComment] = Dictionary(
        comments.compactMap { comment in
          comment.clientId.map { ($0, comment) }
        },
        uniquingKeysWith: { first, _ in first }
      )
      var droppedAny = false
      locals.removeAll { local in
        guard let cid = local.clientId, let copy = hostByClientId[cid] else { return false }
        recordSettledLocalId(local.id, hostId: copy.id)
        carryOverDirtyLocalFields(sessionId: sessionId, local: local, hostCopy: copy)
        retryingLocalThreadCommentIds.remove(local.id)
        failedLocalThreadCommentErrors.removeValue(forKey: local.id)
        dirtyLocalThreadCommentFields.removeValue(forKey: local.id)
        droppedAny = true
        return true
      }
      if droppedAny {
        if locals.isEmpty { localThreadCommentsBySession.removeValue(forKey: sessionId) }
        else { localThreadCommentsBySession[sessionId] = locals }
        persistThreadCommentsOutbox()
      }
    }

    // Sweep any host copy belonging to a locally deleted comment.
    if let deletes = pendingDeleteThreadCommentClientIdsBySession[sessionId], !deletes.isEmpty,
       comments.contains(where: { $0.clientId.map { deletes.contains($0) } ?? false }) {
      spawnTrackedThreadCommentTask(sessionId: sessionId) { [weak self] in
        await self?.sweepPendingDeletedClientIds(sessionId: sessionId)
      }
    }

    rebuildThreadComments(sessionId: sessionId)
  }

  private func recordSettledLocalId(_ localId: String, hostId: String) {
    settledLocalThreadCommentIds[localId] = hostId
    if settledLocalThreadCommentIds.count > 500, let firstKey = settledLocalThreadCommentIds.keys.first {
      settledLocalThreadCommentIds.removeValue(forKey: firstKey)
    }
  }

  private func carryOverDirtyLocalFields(sessionId: String, local: ChatThreadComment, hostCopy: ChatThreadComment) {
    guard let dirty = dirtyLocalThreadCommentFields[local.id] else { return }
    let bodyDiffers = dirty.body != nil && local.body != hostCopy.body
    let includeDiffers = dirty.includeInNextSend != nil && local.includeInNextSend != hostCopy.includeInNextSend
    guard bodyDiffers || includeDiffers else { return }
    var map = pendingHostThreadCommentChangesBySession[sessionId] ?? [:]
    var change = map[hostCopy.id] ?? PendingHostThreadCommentChange(commentId: hostCopy.id)
    if bodyDiffers { change.body = local.body }
    if includeDiffers { change.includeInNextSend = local.includeInNextSend }
    change.deleted = false
    change.version += 1
    change.retrying = false
    map[hostCopy.id] = change
    pendingHostThreadCommentChangesBySession[sessionId] = map
    persistThreadCommentsOutbox()
    startHostCommentMutationWorker(sessionId: sessionId, commentId: hostCopy.id)
  }

  // MARK: - Instant optimistic create / update / delete

  /// Pins a new comment to a quote in an agent reply immediately (0ms optimistic)
  /// and syncs to the host in the background with automatic retry on weak links.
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
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [NSLocalizedDescriptionKey: "This computer’s \(Brand.name) cannot take comments from the phone. Update it to comment here."]
      )
    }
    let trimmedBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedBody.isEmpty else {
      throw NSError(domain: "ADE", code: 16, userInfo: [NSLocalizedDescriptionKey: "Write a comment first."])
    }
    ensureThreadCommentsOutboxHydrated()
    let now = threadCommentNowISO()
    let localId = "local:\(clientId)"
    let optimistic = ChatThreadComment(
      id: localId,
      sessionId: sessionId,
      messageKey: messageKey,
      messageExcerpt: messageExcerpt,
      anchor: .text(quote: quote, prefix: prefix, suffix: suffix),
      body: trimmedBody,
      includeInNextSend: true,
      createdAt: now,
      updatedAt: now,
      clientId: clientId
    )
    var locals = localThreadCommentsBySession[sessionId] ?? []
    if !locals.contains(where: { $0.id == localId }) {
      locals.append(optimistic)
      localThreadCommentsBySession[sessionId] = locals
    }
    failedLocalThreadCommentErrors.removeValue(forKey: localId)
    persistThreadCommentsOutbox()
    rebuildThreadComments(sessionId: sessionId)
    startLocalCreateWorker(sessionId: sessionId, localId: localId)
  }

  /// Edits a comment's note and/or its send-with-next-message flag at 0ms.
  /// Works on BOTH still-saving `local:<clientId>` comments and confirmed host
  /// comments, coalesces rapid taps, and auto-retries on transient link drops.
  func updateThreadComment(
    sessionId: String,
    commentId rawCommentId: String,
    body: String? = nil,
    includeInNextSend: Bool? = nil
  ) async throws {
    guard supportsThreadComments(sessionId: sessionId) else {
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [NSLocalizedDescriptionKey: "This computer’s \(Brand.name) cannot edit comments. Update it to edit them here."]
      )
    }
    let cleanBody: String?
    if let body {
      let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw NSError(domain: "ADE", code: 16, userInfo: [NSLocalizedDescriptionKey: "A comment cannot be empty. Delete it instead."])
      }
      cleanBody = trimmed
    } else {
      cleanBody = nil
    }
    ensureThreadCommentsOutboxHydrated()
    let commentId = resolveSettledThreadCommentId(rawCommentId)

    if commentId.hasPrefix("local:") {
      guard var locals = localThreadCommentsBySession[sessionId],
            let index = locals.firstIndex(where: { $0.id == commentId })
      else { return }
      if let cleanBody { locals[index].body = cleanBody }
      if let includeInNextSend { locals[index].includeInNextSend = includeInNextSend }
      locals[index].updatedAt = threadCommentNowISO()
      localThreadCommentsBySession[sessionId] = locals
      var dirty = dirtyLocalThreadCommentFields[commentId] ?? PendingLocalThreadCommentDirtyFields()
      if let cleanBody { dirty.body = cleanBody }
      if let includeInNextSend { dirty.includeInNextSend = includeInNextSend }
      dirtyLocalThreadCommentFields[commentId] = dirty
      persistThreadCommentsOutbox()
      rebuildThreadComments(sessionId: sessionId)
      if failedLocalThreadCommentErrors[commentId] == nil {
        startLocalCreateWorker(sessionId: sessionId, localId: commentId)
      }
      return
    }

    let hostComment = (hostThreadCommentsBySession[sessionId] ?? []).first { $0.id == commentId }
    var map = pendingHostThreadCommentChangesBySession[sessionId] ?? [:]
    var change = map[commentId] ?? PendingHostThreadCommentChange(commentId: commentId)
    let prevBody = change.body ?? hostComment?.body ?? ""
    let guestTextChanged = hostComment?.author?.kind == "guest" && cleanBody != nil && cleanBody != prevBody
    if let cleanBody { change.body = cleanBody }
    if let includeInNextSend {
      change.includeInNextSend = includeInNextSend
    } else if guestTextChanged {
      change.includeInNextSend = false
    }
    change.deleted = false
    change.retrying = false
    change.version += 1
    map[commentId] = change
    pendingHostThreadCommentChangesBySession[sessionId] = map
    persistThreadCommentsOutbox()
    rebuildThreadComments(sessionId: sessionId)
    startHostCommentMutationWorker(sessionId: sessionId, commentId: commentId)
  }

  /// Removes ANY comment (both still-saving `local:<clientId>` and host) at 0ms,
  /// excludes any already-landed copy from Send, and auto-retries on weak links.
  func deleteThreadComment(sessionId: String, commentId rawCommentId: String) async throws {
    guard supportsThreadComments(sessionId: sessionId) else {
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [NSLocalizedDescriptionKey: "This computer’s \(Brand.name) cannot delete comments. Update it to delete them here."]
      )
    }
    ensureThreadCommentsOutboxHydrated()
    let commentId = resolveSettledThreadCommentId(rawCommentId)

    if commentId.hasPrefix("local:") {
      guard var locals = localThreadCommentsBySession[sessionId],
            let idx = locals.firstIndex(where: { $0.id == commentId })
      else { return }
      let removed = locals.remove(at: idx)
      if locals.isEmpty { localThreadCommentsBySession.removeValue(forKey: sessionId) }
      else { localThreadCommentsBySession[sessionId] = locals }
      retryingLocalThreadCommentIds.remove(commentId)
      failedLocalThreadCommentErrors.removeValue(forKey: commentId)
      dirtyLocalThreadCommentFields.removeValue(forKey: commentId)
      if let cid = removed.clientId, attemptedLocalThreadCommentClientIds.contains(cid) {
        var deletes = pendingDeleteThreadCommentClientIdsBySession[sessionId] ?? []
        deletes.insert(cid)
        pendingDeleteThreadCommentClientIdsBySession[sessionId] = deletes
        persistThreadCommentsOutbox()
        rebuildThreadComments(sessionId: sessionId)
        spawnTrackedThreadCommentTask(sessionId: sessionId) { [weak self] in
          await self?.sweepPendingDeletedClientIds(sessionId: sessionId)
        }
        return
      }
      persistThreadCommentsOutbox()
      rebuildThreadComments(sessionId: sessionId)
      return
    }

    var map = pendingHostThreadCommentChangesBySession[sessionId] ?? [:]
    var change = map[commentId] ?? PendingHostThreadCommentChange(commentId: commentId)
    change.deleted = true
    change.retrying = false
    change.version += 1
    map[commentId] = change
    pendingHostThreadCommentChangesBySession[sessionId] = map
    persistThreadCommentsOutbox()
    rebuildThreadComments(sessionId: sessionId)
    startHostCommentMutationWorker(sessionId: sessionId, commentId: commentId)
  }

  /// Retries a permanently failed local comment create.
  func retryFailedThreadComment(sessionId: String, commentId: String) {
    guard failedLocalThreadCommentErrors[commentId] != nil else { return }
    failedLocalThreadCommentErrors.removeValue(forKey: commentId)
    retryingLocalThreadCommentIds.insert(commentId)
    persistThreadCommentsOutbox()
    rebuildThreadComments(sessionId: sessionId)
    startLocalCreateWorker(sessionId: sessionId, localId: commentId)
  }

  /// Discards a permanently failed local comment (and cleans up any host copy if one landed).
  func discardFailedThreadComment(sessionId: String, commentId: String) {
    Task { @MainActor [weak self] in
      try? await self?.deleteThreadComment(sessionId: sessionId, commentId: commentId)
    }
  }

  // MARK: - Background sync workers, backoff retry & pre-send flush

  @discardableResult
  private func spawnTrackedThreadCommentTask(
    sessionId: String,
    operation: @escaping @MainActor () async -> Void
  ) -> Task<Void, Never> {
    let taskId = UUID()
    let task = Task { @MainActor [weak self] in
      await operation()
      guard let self else { return }
      self.threadCommentMutationTasksBySession[sessionId]?.removeValue(forKey: taskId)
      if self.threadCommentMutationTasksBySession[sessionId]?.isEmpty == true {
        self.threadCommentMutationTasksBySession.removeValue(forKey: sessionId)
      }
    }
    var map = threadCommentMutationTasksBySession[sessionId] ?? [:]
    map[taskId] = task
    threadCommentMutationTasksBySession[sessionId] = map
    return task
  }

  private func scheduleThreadCommentRetry(sessionId: String) {
    guard threadCommentRetryTasksBySession[sessionId] == nil else { return }
    let attempt = threadCommentRetryAttemptsBySession[sessionId, default: 0]
    threadCommentRetryAttemptsBySession[sessionId] = attempt + 1
    let delay = threadCommentRetryBackoffSeconds[min(attempt, threadCommentRetryBackoffSeconds.count - 1)]
    let task = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard let self, !Task.isCancelled else { return }
      self.threadCommentRetryTasksBySession.removeValue(forKey: sessionId)
      guard self.hasPendingThreadCommentSync(sessionId: sessionId) else { return }
      await self.flushPendingThreadCommentSync(sessionId: sessionId)
    }
    threadCommentRetryTasksBySession[sessionId] = task
  }

  private func startLocalCreateWorker(sessionId: String, localId: String) {
    guard !activeLocalThreadCommentWorkerIds.contains(localId) else { return }
    guard (localThreadCommentsBySession[sessionId] ?? []).contains(where: { $0.id == localId }),
          failedLocalThreadCommentErrors[localId] == nil
    else { return }
    activeLocalThreadCommentWorkerIds.insert(localId)
    spawnTrackedThreadCommentTask(sessionId: sessionId) { [weak self] in
      guard let self else { return }
      defer { self.activeLocalThreadCommentWorkerIds.remove(localId) }
      guard let local = (self.localThreadCommentsBySession[sessionId] ?? []).first(where: { $0.id == localId }) else {
        return
      }
      guard case .text(let quote, let prefix, let suffix) = local.anchor else { return }
      let clientId = local.clientId ?? workThreadCommentClientId()
      self.attemptedLocalThreadCommentClientIds.insert(clientId)
      self.persistThreadCommentsOutbox()

      let action = self.chatActionName("chat.createThreadComment", sessionId: sessionId)
      let scope = self.chatCommandScope(for: sessionId)
      do {
        let created = try await self.sendDecodableCommand(
          action: action,
          args: [
            "sessionId": sessionId,
            "messageKey": local.messageKey,
            "messageExcerpt": local.messageExcerpt,
            "anchor": ["kind": "text", "quote": quote, "prefix": prefix, "suffix": suffix],
            "body": local.body,
            "clientId": clientId,
          ],
          targetProjectId: scope.projectId,
          targetProjectRootPath: scope.rootPath,
          commandId: "tc-create-\(clientId)",
          queueWhenOffline: false,
          as: ChatThreadComment.self
        )
        self.threadCommentRetryAttemptsBySession.removeValue(forKey: sessionId)
        ProductAnalytics.shared.captureFeature(.threadComment, outcome: .completed)
        self.recordSettledLocalId(localId, hostId: created.id)

        guard let stillLocal = (self.localThreadCommentsBySession[sessionId] ?? []).first(where: { $0.id == localId }) else {
          // User deleted the optimistic comment while `create` was in flight: delete the host copy.
          await self.deleteHostCommentCopy(sessionId: sessionId, hostCommentId: created.id, clientId: clientId)
          return
        }

        // Preserve any edit/toggle made while `create` was in flight.
        if stillLocal.body != created.body || stillLocal.includeInNextSend != created.includeInNextSend {
          self.dirtyLocalThreadCommentFields[localId] = PendingLocalThreadCommentDirtyFields(
            body: stillLocal.body != created.body ? stillLocal.body : nil,
            includeInNextSend: stillLocal.includeInNextSend != created.includeInNextSend ? stillLocal.includeInNextSend : nil
          )
          self.carryOverDirtyLocalFields(sessionId: sessionId, local: stillLocal, hostCopy: created)
        }

        if var locals = self.localThreadCommentsBySession[sessionId] {
          locals.removeAll { $0.id == localId }
          if locals.isEmpty { self.localThreadCommentsBySession.removeValue(forKey: sessionId) }
          else { self.localThreadCommentsBySession[sessionId] = locals }
        }
        self.retryingLocalThreadCommentIds.remove(localId)
        self.failedLocalThreadCommentErrors.removeValue(forKey: localId)
        self.dirtyLocalThreadCommentFields.removeValue(forKey: localId)
        var host = self.hostThreadCommentsBySession[sessionId] ?? []
        if !host.contains(where: { $0.id == created.id }) {
          host.append(created)
          self.hostThreadCommentsBySession[sessionId] = host
        }
        self.persistThreadCommentsOutbox()
        self.rebuildThreadComments(sessionId: sessionId)
      } catch {
        guard (self.localThreadCommentsBySession[sessionId] ?? []).contains(where: { $0.id == localId }) else {
          return
        }
        if threadCommentErrorIsGone(error) {
          if var locals = self.localThreadCommentsBySession[sessionId] {
            locals.removeAll { $0.id == localId }
            if locals.isEmpty { self.localThreadCommentsBySession.removeValue(forKey: sessionId) }
            else { self.localThreadCommentsBySession[sessionId] = locals }
          }
          self.retryingLocalThreadCommentIds.remove(localId)
          self.failedLocalThreadCommentErrors.removeValue(forKey: localId)
          self.dirtyLocalThreadCommentFields.removeValue(forKey: localId)
          self.pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(clientId)
          self.persistThreadCommentsOutbox()
          self.rebuildThreadComments(sessionId: sessionId)
          try? await self.refreshThreadComments(sessionId: sessionId)
          return
        }
        if threadCommentIsTransientSyncError(error) {
          self.retryingLocalThreadCommentIds.insert(localId)
          self.persistThreadCommentsOutbox()
          self.rebuildThreadComments(sessionId: sessionId)
          self.scheduleThreadCommentRetry(sessionId: sessionId)
        } else {
          self.retryingLocalThreadCommentIds.remove(localId)
          self.failedLocalThreadCommentErrors[localId] = error.localizedDescription
          self.persistThreadCommentsOutbox()
          self.rebuildThreadComments(sessionId: sessionId)
        }
      }
    }
  }

  private func startHostCommentMutationWorker(sessionId: String, commentId: String) {
    let workerKey = "\(sessionId)\0\(commentId)"
    guard !activeHostThreadCommentWorkerKeys.contains(workerKey) else { return }
    activeHostThreadCommentWorkerKeys.insert(workerKey)
    spawnTrackedThreadCommentTask(sessionId: sessionId) { [weak self] in
      guard let self else { return }
      defer { self.activeHostThreadCommentWorkerKeys.remove(workerKey) }
      while let current = self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId] {
        let sentVersion = current.version
        let scope = self.chatCommandScope(for: sessionId)
        do {
          if current.deleted {
            let action = self.chatActionName("chat.deleteThreadComment", sessionId: sessionId)
            let response = try await self.sendCommand(
              action: action,
              args: ["sessionId": sessionId, "commentId": commentId],
              targetProjectId: scope.projectId,
              targetProjectRootPath: scope.rootPath,
              queueWhenOffline: false
            )
            if let payload = response as? [String: Any], payload["queued"] as? Bool == true {
              throw QueuedRemoteCommandError(action: action)
            }
            self.threadCommentRetryAttemptsBySession.removeValue(forKey: sessionId)
            let latest = self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId]
            if latest == nil || latest?.version == sentVersion {
              self.pendingHostThreadCommentChangesBySession[sessionId]?.removeValue(forKey: commentId)
              if self.pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty == true {
                self.pendingHostThreadCommentChangesBySession.removeValue(forKey: sessionId)
              }
              self.hostThreadCommentsBySession[sessionId]?.removeAll { $0.id == commentId }
              self.persistThreadCommentsOutbox()
              self.rebuildThreadComments(sessionId: sessionId)
              break
            }
          } else {
            let action = self.chatActionName("chat.updateThreadComment", sessionId: sessionId)
            var args: [String: Any] = ["sessionId": sessionId, "commentId": commentId]
            if let body = current.body { args["body"] = body }
            if let include = current.includeInNextSend { args["includeInNextSend"] = include }
            let updated = try await self.sendDecodableCommand(
              action: action,
              args: args,
              targetProjectId: scope.projectId,
              targetProjectRootPath: scope.rootPath,
              queueWhenOffline: false,
              as: ChatThreadComment.self
            )
            self.threadCommentRetryAttemptsBySession.removeValue(forKey: sessionId)
            if var host = self.hostThreadCommentsBySession[sessionId],
               let idx = host.firstIndex(where: { $0.id == updated.id }) {
              host[idx] = updated
              self.hostThreadCommentsBySession[sessionId] = host
            }
            let latest = self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId]
            if latest == nil || latest?.version == sentVersion {
              self.pendingHostThreadCommentChangesBySession[sessionId]?.removeValue(forKey: commentId)
              if self.pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty == true {
                self.pendingHostThreadCommentChangesBySession.removeValue(forKey: sessionId)
              }
              self.persistThreadCommentsOutbox()
              self.rebuildThreadComments(sessionId: sessionId)
              break
            }
          }
        } catch {
          if threadCommentErrorIsGone(error) {
            self.pendingHostThreadCommentChangesBySession[sessionId]?.removeValue(forKey: commentId)
            if self.pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty == true {
              self.pendingHostThreadCommentChangesBySession.removeValue(forKey: sessionId)
            }
            self.hostThreadCommentsBySession[sessionId]?.removeAll { $0.id == commentId }
            self.persistThreadCommentsOutbox()
            self.rebuildThreadComments(sessionId: sessionId)
            break
          }
          if threadCommentIsTransientSyncError(error) {
            if var latest = self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId] {
              latest.retrying = true
              self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId] = latest
              self.persistThreadCommentsOutbox()
              self.rebuildThreadComments(sessionId: sessionId)
              self.scheduleThreadCommentRetry(sessionId: sessionId)
            }
            break
          }
          let latest = self.pendingHostThreadCommentChangesBySession[sessionId]?[commentId]
          if latest == nil || latest?.version == sentVersion {
            self.pendingHostThreadCommentChangesBySession[sessionId]?.removeValue(forKey: commentId)
            if self.pendingHostThreadCommentChangesBySession[sessionId]?.isEmpty == true {
              self.pendingHostThreadCommentChangesBySession.removeValue(forKey: sessionId)
            }
            self.persistThreadCommentsOutbox()
            self.rebuildThreadComments(sessionId: sessionId)
            try? await self.refreshThreadComments(sessionId: sessionId)
            break
          }
        }
      }
    }
  }

  private func deleteHostCommentCopy(sessionId: String, hostCommentId: String, clientId: String) async {
    let scope = chatCommandScope(for: sessionId)
    let action = chatActionName("chat.deleteThreadComment", sessionId: sessionId)
    do {
      _ = try await sendCommand(
        action: action,
        args: ["sessionId": sessionId, "commentId": hostCommentId],
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        queueWhenOffline: false
      )
      pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(clientId)
      if pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty == true {
        pendingDeleteThreadCommentClientIdsBySession.removeValue(forKey: sessionId)
      }
      hostThreadCommentsBySession[sessionId]?.removeAll { $0.id == hostCommentId }
      persistThreadCommentsOutbox()
      rebuildThreadComments(sessionId: sessionId)
    } catch {
      if threadCommentErrorIsGone(error) {
        pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(clientId)
        if pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty == true {
          pendingDeleteThreadCommentClientIdsBySession.removeValue(forKey: sessionId)
        }
        persistThreadCommentsOutbox()
      } else if threadCommentIsTransientSyncError(error) {
        scheduleThreadCommentRetry(sessionId: sessionId)
      }
    }
  }

  private func sweepPendingDeletedClientIds(sessionId: String) async {
    guard let pending = pendingDeleteThreadCommentClientIdsBySession[sessionId], !pending.isEmpty else { return }
    let scope = chatCommandScope(for: sessionId)
    do {
      let response = try await sendCommand(
        action: chatActionName("chat.listThreadComments", sessionId: sessionId),
        args: ["sessionId": sessionId],
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        queueWhenOffline: false
      )
      let list = decodeThreadComments(response)
      let matches = list.filter { comment in
        guard let cid = comment.clientId else { return false }
        return pending.contains(cid)
      }
      for copy in matches {
        do {
          _ = try await sendCommand(
            action: chatActionName("chat.deleteThreadComment", sessionId: sessionId),
            args: ["sessionId": sessionId, "commentId": copy.id],
            targetProjectId: scope.projectId,
            targetProjectRootPath: scope.rootPath,
            queueWhenOffline: false
          )
          if let cid = copy.clientId {
            pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(cid)
          }
        } catch {
          if threadCommentErrorIsGone(error), let cid = copy.clientId {
            pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(cid)
          } else {
            throw error
          }
        }
      }
      let matchedIds = Set(matches.compactMap(\.clientId))
      for cid in pending where !matchedIds.contains(cid) {
        pendingDeleteThreadCommentClientIdsBySession[sessionId]?.remove(cid)
      }
      if pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty == true {
        pendingDeleteThreadCommentClientIdsBySession.removeValue(forKey: sessionId)
      }
      persistThreadCommentsOutbox()
      let deletedHostIds = Set(matches.map(\.id))
      applyHostThreadComments(list.filter { !deletedHostIds.contains($0.id) }, sessionId: sessionId)
    } catch {
      if threadCommentIsTransientSyncError(error) {
        scheduleThreadCommentRetry(sessionId: sessionId)
      }
    }
  }

  /// Immediately kicks off retries for every pending/retrying comment mutation in this session.
  func flushPendingThreadCommentSync(sessionId: String) async {
    ensureThreadCommentsOutboxHydrated()
    guard chatHostHasLink(sessionId: sessionId), supportsThreadComments(sessionId: sessionId) else { return }
    threadCommentRetryTasksBySession.removeValue(forKey: sessionId)?.cancel()
    threadCommentRetryAttemptsBySession.removeValue(forKey: sessionId)

    for local in localThreadCommentsBySession[sessionId] ?? [] where failedLocalThreadCommentErrors[local.id] == nil {
      startLocalCreateWorker(sessionId: sessionId, localId: local.id)
    }
    for commentId in Array((pendingHostThreadCommentChangesBySession[sessionId] ?? [:]).keys) {
      startHostCommentMutationWorker(sessionId: sessionId, commentId: commentId)
    }
    if !(pendingDeleteThreadCommentClientIdsBySession[sessionId]?.isEmpty ?? true) {
      spawnTrackedThreadCommentTask(sessionId: sessionId) { [weak self] in
        await self?.sweepPendingDeletedClientIds(sessionId: sessionId)
      }
    }
  }

  /// Flushes all pending comment mutations before a send and waits up to
  /// `timeoutSeconds`. Throws when intended comments or edits/deletes could not
  /// reach the host, so a send never silently drops comments on a dead link.
  func flushThreadCommentsForSend(
    sessionId: String,
    intended: [ChatThreadComment],
    timeoutSeconds: TimeInterval = 12.0
  ) async throws {
    guard hasPendingThreadCommentSync(sessionId: sessionId) else { return }
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    // Up to two passes: if an older in-flight attempt from before reconnect
    // fails transiently while waiting, fire one fresh flush pass before failing Send.
    for _ in 0..<2 {
      await flushPendingThreadCommentSync(sessionId: sessionId)
      while let tasks = threadCommentMutationTasksBySession[sessionId], !tasks.isEmpty {
        let remaining = deadline.timeIntervalSinceNow
        if remaining <= 0 { break }
        let snapshotTasks = Array(tasks.values)
        await withTaskGroup(of: Void.self) { group in
          group.addTask {
            for task in snapshotTasks { await task.value }
          }
          group.addTask {
            try? await Task.sleep(nanoseconds: UInt64(max(0.05, remaining) * 1_000_000_000))
          }
          _ = await group.next()
          group.cancelAll()
        }
      }
      if !hasPendingThreadCommentSync(sessionId: sessionId) { break }
      if deadline.timeIntervalSinceNow <= 0 { break }
    }
    if hasUnsyncedThreadCommentsForSend(sessionId: sessionId, intended: intended) {
      throw NSError(
        domain: "ADE",
        code: 17,
        userInfo: [
          NSLocalizedDescriptionKey: "Your comments couldn’t finish syncing to the chat’s computer yet, so nothing was sent. Try Send again in a moment.",
        ]
      )
    }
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

  func refreshThreadComments(sessionId: String, retryOnChange: Bool = false) async throws {
    let action = chatActionName("chat.listThreadComments", sessionId: sessionId)
    guard supportsThreadComments(sessionId: sessionId) else { return }
    let scope = chatCommandScope(for: sessionId)
    let thread = chatThreadKey(for: sessionId)
    let startedAt = threadCommentsWriteVersion[sessionId, default: 0]
    let response = try await sendCommand(
      action: action,
      args: ["sessionId": sessionId],
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false
    )
    if let payload = response as? [String: Any], payload["queued"] as? Bool == true {
      throw QueuedRemoteCommandError(action: action)
    }
    guard chatThreadKey(for: sessionId) == thread, response is [Any] else { return }
    // A live update or local save won the race. A save may have appended
    // to the pre-send list, so check once more without dropping the save.
    guard threadCommentsWriteVersion[sessionId, default: 0] == startedAt else {
      if retryOnChange, !threadComments(sessionId: sessionId).isEmpty {
        try await refreshThreadComments(sessionId: sessionId)
      }
      return
    }
    applyHostThreadComments(decodeThreadComments(response), sessionId: sessionId)
  }
}
