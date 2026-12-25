import Foundation
import os

extension LaneShareGuestStore {
  // MARK: - Chats (Subscriptions, Feedback, Collaborate, Decide)

  func selectChatSession(_ sessionId: String?) {
    if let previous = activeChatSessionId, previous != sessionId {
      activeConnection?.unsubscribeChat(sessionId: previous)
    }
    activeChatSessionId = sessionId
    guard let sessionId, let conn = activeConnection else { return }
    conn.subscribeChat(sessionId: sessionId)
    Task {
      await loadChatSummary(sessionId: sessionId)
      await refreshComments(sessionId: sessionId)
      await refreshPendingInputs(sessionId: sessionId)
      if rights?.speak.drafts == true {
        await refreshDrafts()
      }
    }
  }

  @discardableResult
  func loadChatSummary(sessionId: String) async -> AgentChatSessionSummary? {
    guard let conn = activeConnection, conn.state.isConnected else { return nil }
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    do {
      let summary = try await conn.sendDecodableCommand(
        action: "chat.getSummary",
        args: ["sessionId": sessionId],
        as: AgentChatSessionSummary.self
      )
      guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return nil }
      chatSummariesBySession[sessionId] = summary
      return summary
    } catch {
      laneShareGuestStoreLog.warning("loadChatSummary failed: \(error.localizedDescription, privacy: .public)")
      return nil
    }
  }

  func loadChatHistory(sessionId: String) {
    activeConnection?.requestChatHistory(sessionId: sessionId)
  }

  func refreshComments(sessionId: String) async {
    guard let conn = activeConnection, conn.state.isConnected else { return }
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw: Any
    do {
      raw = try await conn.sendCommand(action: "chat.listThreadComments", args: ["sessionId": sessionId])
    } catch {
      laneShareGuestStoreLog.warning("refreshComments failed: \(error.localizedDescription, privacy: .public)")
      return
    }
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    guard let list = raw as? [Any] else { return }
    let decoded: [ChatThreadComment] = list.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: ChatThreadComment.self)
      } catch {
        laneShareGuestStoreLog.warning("refreshComments decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
    commentsBySession[sessionId] = decoded
  }

  func createComment(
    sessionId: String,
    messageKey: String,
    messageExcerpt: String,
    quote: String,
    prefix: String = "",
    suffix: String = "",
    body: String
  ) async throws {
    let conn = try requireActiveConnection()
    let isCurrent = commentWriteScope(conn)
    let clientId = workThreadCommentClientId()
    let localId = "local:\(clientId)"
    let now = ISO8601DateFormatter().string(from: Date())
    let optimistic = ChatThreadComment(
      id: localId,
      sessionId: sessionId,
      messageKey: messageKey,
      messageExcerpt: messageExcerpt,
      anchor: .text(quote: quote, prefix: prefix, suffix: suffix),
      body: body,
      includeInNextSend: false,
      createdAt: now,
      updatedAt: now,
      clientId: clientId
    )
    var current = commentsBySession[sessionId] ?? []
    current.append(optimistic)
    commentsBySession[sessionId] = current
    do {
      let raw = try await conn.sendCommand(
        action: "chat.createThreadComment",
        args: [
          "sessionId": sessionId,
          "messageKey": messageKey,
          "messageExcerpt": messageExcerpt,
          "anchor": ["kind": "text", "quote": quote, "prefix": prefix, "suffix": suffix],
          "body": body,
          "clientId": clientId,
        ]
      )
      guard isCurrent() else { return }
      if let created = try? LaneShareGuestConnection.decode(raw, as: ChatThreadComment.self) {
        var list = commentsBySession[sessionId] ?? []
        list.removeAll { $0.id == localId || $0.id == created.id }
        list.append(created)
        commentsBySession[sessionId] = list
      } else {
        await refreshComments(sessionId: sessionId)
      }
    } catch {
      if isCurrent() { commentsBySession[sessionId]?.removeAll { $0.id == localId } }
      throw error
    }
  }

  func updateComment(sessionId: String, commentId: String, body: String) async throws {
    let conn = try requireActiveConnection()
    let isCurrent = commentWriteScope(conn)
    let previous = commentsBySession[sessionId]?.first { $0.id == commentId }
    replaceComment(sessionId: sessionId, commentId: commentId) { $0.body = body }
    do {
      let raw = try await conn.sendCommand(
        action: "chat.updateThreadComment",
        args: ["sessionId": sessionId, "commentId": commentId, "body": body]
      )
      guard isCurrent() else { return }
      if let updated = try? LaneShareGuestConnection.decode(raw, as: ChatThreadComment.self) {
        replaceComment(sessionId: sessionId, commentId: updated.id) { $0 = updated }
      }
    } catch {
      // Only this comment goes back: others may have changed meanwhile.
      if isCurrent(), let previous {
        replaceComment(sessionId: sessionId, commentId: commentId) { shown in
          if shown.body == body { shown.body = previous.body }
        }
      }
      throw error
    }
  }

  func deleteComment(sessionId: String, commentId: String) async throws {
    let conn = try requireActiveConnection()
    let isCurrent = commentWriteScope(conn)
    let list = commentsBySession[sessionId] ?? []
    let index = list.firstIndex { $0.id == commentId }
    commentsBySession[sessionId]?.removeAll { $0.id == commentId }
    do {
      _ = try await conn.sendCommand(
        action: "chat.deleteThreadComment",
        args: ["sessionId": sessionId, "commentId": commentId]
      )
    } catch {
      if isCurrent(), let index, commentsBySession[sessionId]?.contains(where: { $0.id == commentId }) != true {
        var shown = commentsBySession[sessionId] ?? []
        shown.insert(list[index], at: min(index, shown.count))
        commentsBySession[sessionId] = shown
      }
      throw error
    }
  }

  /// Whether a comment write still belongs to the share it started on.
  private func commentWriteScope(_ conn: LaneShareGuestConnection) -> () -> Bool {
    let grantId = activeGrantId
    let epoch = accountEpoch
    return { [weak self] in
      guard let self else { return false }
      return activeGrantId == grantId && accountEpoch == epoch && activeConnection === conn
    }
  }

  private func replaceComment(sessionId: String, commentId: String, _ change: (inout ChatThreadComment) -> Void) {
    guard var list = commentsBySession[sessionId],
          let index = list.firstIndex(where: { $0.id == commentId })
    else { return }
    change(&list[index])
    commentsBySession[sessionId] = list
  }

  func refreshDrafts() async {
    guard let conn = activeConnection, conn.state.isConnected, rights?.speak.drafts == true else { return }
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw: Any
    do {
      raw = try await conn.sendCommand(action: "chat.listDrafts")
    } catch {
      laneShareGuestStoreLog.warning("refreshDrafts failed: \(error.localizedDescription, privacy: .public)")
      return
    }
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    let rows: [Any]
    if let arr = raw as? [Any] {
      rows = arr
    } else if let dict = raw as? [String: Any], let arr = dict["drafts"] as? [Any] {
      rows = arr
    } else {
      rows = []
    }
    drafts = rows.compactMap { row in
      do {
        return try LaneShareGuestConnection.decode(row, as: DraftEntry.self)
      } catch {
        laneShareGuestStoreLog.warning("refreshDrafts decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  func createDraft(originSessionId: String, text: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.createDraft",
      args: ["originSessionId": originSessionId, "text": text]
    )
    await refreshDrafts()
  }

  func updateDraft(draftId: String, text: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.updateDraft",
      args: ["id": draftId, "text": text]
    )
    await refreshDrafts()
  }

  func deleteDraft(draftId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.deleteDraft",
      args: ["id": draftId]
    )
    drafts.removeAll { $0.id == draftId }
    await refreshDrafts()
  }

  /// Sends a message to a shared chat.
  /// Mirrors `laneShareGuestAgentChatApi.ts`:
  /// - If `speak.send` is off and `speak.drafts` is on, saves a draft instead and returns `true`.
  /// - If the host refuses with a model/mode lock and `speak.drafts` is on, falls back to saving
  ///   a draft so the guest's text is never lost, and returns `true`.
  /// - Returns `false` when sent as a live turn.
  @discardableResult
  func sendMessage(sessionId: String, text: String) async throws -> Bool {
    let conn = try requireActiveConnection()
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }

    if let rights, !rights.speak.send, rights.speak.drafts {
      try await createDraft(originSessionId: sessionId, text: trimmed)
      return true
    }

    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let sendId = "lsg-\(Int64(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8))"
    do {
      _ = try await conn.sendCommand(
        action: "chat.send",
        args: ["sessionId": sessionId, "text": trimmed, "clientSendId": sendId]
      )
      guard activeGrantId == expectedGrantId, accountEpoch == epoch else { return false }
      await refreshGuestState()
      return false
    } catch {
      guard activeGrantId == expectedGrantId, accountEpoch == epoch else { throw error }
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if (code == "lane_share_model_locked" || code == "lane_share_permission_locked"),
         rights?.speak.drafts == true {
        try await createDraft(originSessionId: sessionId, text: trimmed)
        guard activeGrantId == expectedGrantId, accountEpoch == epoch else { return true }
        activeNotice = LaneShareGuestProblem(
          code: code,
          message: "Saved as a draft for \(activeOwnerName) because this chat's model or mode is locked."
        )
        return true
      }
      throw error
    }
  }

  /// Steers a running turn (or saves a draft when only drafts are allowed).
  @discardableResult
  func steerMessage(sessionId: String, text: String, dispatchMode: String? = nil) async throws -> Bool {
    let conn = try requireActiveConnection()
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }

    if let rights, !rights.speak.send, !rights.speak.steer, rights.speak.drafts {
      try await createDraft(originSessionId: sessionId, text: trimmed)
      return true
    }

    let expectedGrantId = activeGrantId
    let expectedEpoch = accountEpoch
    var args: [String: Any] = ["sessionId": sessionId, "text": trimmed]
    if let dispatchMode { args["dispatchMode"] = dispatchMode }
    do {
      _ = try await conn.sendCommand(action: "chat.steer", args: args)
      guard activeGrantId == expectedGrantId, accountEpoch == expectedEpoch, activeConnection === conn else { return false }
      await refreshGuestState()
      return false
    } catch {
      guard activeGrantId == expectedGrantId, accountEpoch == expectedEpoch, activeConnection === conn else { throw error }
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if (code == "lane_share_model_locked" || code == "lane_share_permission_locked"),
         rights?.speak.drafts == true {
        try await createDraft(originSessionId: sessionId, text: trimmed)
        guard activeGrantId == expectedGrantId, accountEpoch == expectedEpoch else { return true }
        activeNotice = LaneShareGuestProblem(
          code: code,
          message: "Saved as a draft for \(activeOwnerName) because this chat's model or mode is locked."
        )
        return true
      }
      throw error
    }
  }

  func interruptTurn(sessionId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(action: "chat.interrupt", args: ["sessionId": sessionId])
  }

  func cancelSteer(sessionId: String, steerId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(action: "chat.cancelSteer", args: ["sessionId": sessionId, "steerId": steerId])
  }

  /// Starts a new chat in the shared lane using an owner-allowed model/reasoning/mode (`chat.create`).
  @discardableResult
  func startNewChat(
    provider: String? = nil,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil
  ) async throws -> LaneShareGuestSession {
    let conn = try requireActiveConnection()
    var args: [String: Any] = [:]
    if let provider, !provider.isEmpty { args["provider"] = provider }
    if let modelId, !modelId.isEmpty { args["modelId"] = modelId }
    if let reasoningEffort, !reasoningEffort.isEmpty { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !permissionMode.isEmpty { args["permissionMode"] = permissionMode }

    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw = try await conn.sendCommand(action: "chat.create", args: args)
    let dict = raw as? [String: Any]
    let sessionId = (dict?["sessionId"] as? String) ?? (dict?["id"] as? String)
    guard let sessionId, !sessionId.isEmpty else {
      throw LaneShareGuestDirectoryError(code: "command_failed", message: "The owner's computer did not start the chat.")
    }
    var refreshed: [LaneShareGuestSession] = []
    do {
      refreshed = try await conn.refreshSessions()
    } catch {
      laneShareGuestStoreLog.warning("startNewChat refreshSessions failed: \(error.localizedDescription, privacy: .public)")
    }
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else {
      return LaneShareGuestSession(
        sessionId: sessionId,
        laneId: conn.laneId,
        kind: .chat,
        title: (dict?["title"] as? String) ?? "New chat",
        status: "idle",
        active: false,
        toolType: "agent_chat",
        parentSessionId: nil,
        startedAt: nil,
        modelId: modelId,
        permissionMode: permissionMode
      )
    }
    if let found = refreshed.first(where: { $0.sessionId == sessionId }) {
      selectChatSession(found.sessionId)
      return found
    }
    let fallback = LaneShareGuestSession(
      sessionId: sessionId,
      laneId: conn.laneId,
      kind: .chat,
      title: (dict?["title"] as? String) ?? "New chat",
      status: "idle",
      active: false,
      toolType: "agent_chat",
      parentSessionId: nil,
      startedAt: nil,
      modelId: modelId,
      permissionMode: permissionMode
    )
    conn.registerLocalSession(fallback)
    selectChatSession(fallback.sessionId)
    return fallback
  }

  func updateChatSettings(
    sessionId: String,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil
  ) async throws {
    let conn = try requireActiveConnection()
    var args: [String: Any] = ["sessionId": sessionId]
    if let modelId, !(rights?.run.models.isEmpty ?? true) { args["modelId"] = modelId }
    if let reasoningEffort, !(rights?.run.reasoningLevels.isEmpty ?? true) { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !(rights?.run.permissionModes.isEmpty ?? true) { args["permissionMode"] = permissionMode }
    guard args.count > 1 else { return }
    _ = try await conn.sendCommand(action: "chat.updateSession", args: args)
    await loadChatSummary(sessionId: sessionId)
  }

  func refreshPendingInputs(sessionId: String) async {
    guard let conn = activeConnection, conn.state.isConnected else { return }
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw: Any
    do {
      raw = try await conn.sendCommand(action: "chat.listPendingInputs", args: ["sessionId": sessionId])
    } catch {
      laneShareGuestStoreLog.warning("refreshPendingInputs failed: \(error.localizedDescription, privacy: .public)")
      return
    }
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any],
              let arr = (dict["requests"] as? [Any]) ?? (dict["items"] as? [Any]) {
      items = arr
    } else {
      items = []
    }
    pendingInputsBySession[sessionId] = items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: LaneShareGuestPendingInput.self)
      } catch {
        laneShareGuestStoreLog.warning("refreshPendingInputs decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  func approvePendingInput(sessionId: String, itemId: String, decision: String, responseText: String? = nil) async throws {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    var args: [String: Any] = ["sessionId": sessionId, "itemId": itemId, "decision": decision]
    if let responseText, !responseText.isEmpty { args["responseText"] = responseText }
    _ = try await conn.sendCommand(action: "chat.approve", args: args)
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    pendingInputsBySession[sessionId]?.removeAll { $0.id == itemId }
    await refreshPendingInputs(sessionId: sessionId)
  }

  func respondToPendingInput(
    sessionId: String,
    itemId: String,
    decision: String? = nil,
    answers: [String: Any]? = nil,
    responseText: String? = nil,
    planAction: String? = nil
  ) async throws {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    var args: [String: Any] = ["sessionId": sessionId, "itemId": itemId]
    if let decision { args["decision"] = decision }
    if let answers { args["answers"] = answers }
    if let responseText { args["responseText"] = responseText }
    if let planAction { args["planAction"] = planAction }
    _ = try await conn.sendCommand(action: "chat.respondToInput", args: args)
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    pendingInputsBySession[sessionId]?.removeAll { $0.id == itemId }
    await refreshPendingInputs(sessionId: sessionId)
  }

  func dismissPendingInput(sessionId: String, itemId: String) async throws {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    _ = try await conn.sendCommand(action: "chat.dismissPendingInput", args: ["sessionId": sessionId, "itemId": itemId])
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else { return }
    pendingInputsBySession[sessionId]?.removeAll { $0.id == itemId }
    await refreshPendingInputs(sessionId: sessionId)
  }

  func getTurnFileDiff(sessionId: String, beforeSha: String, afterSha: String, filePath: String) async throws -> FileDiff {
    let conn = try requireActiveConnection()
    return try await conn.sendDecodableCommand(
      action: "chat.getTurnFileDiff",
      args: ["sessionId": sessionId, "beforeSha": beforeSha, "afterSha": afterSha, "filePath": filePath],
      as: FileDiff.self
    )
  }

  func getImageDataUrl(sessionId: String, path: String) async throws -> String? {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "chat.getImageDataUrl", args: ["sessionId": sessionId, "path": path])
    return (raw as? [String: Any])?["dataUrl"] as? String
  }
}
