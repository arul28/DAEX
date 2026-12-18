import Foundation
import os

struct LaneShareGuestFilePatch: Equatable, Sendable {
  let patch: String
  let isTruncated: Bool
}

extension LaneShareGuestStore {
  // MARK: - Git, Diffs & PR Summary

  @discardableResult
  func loadGitChanges() async throws -> DiffChanges {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let result = try await conn.sendDecodableCommand(action: "git.getChanges", as: DiffChanges.self)
    if activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn {
      gitChanges = result
    }
    return result
  }

  @discardableResult
  func loadBranchChanges() async throws -> BranchDiffChanges {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let result = try await conn.sendDecodableCommand(action: "git.getBranchChanges", as: BranchDiffChanges.self)
    if activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn {
      branchChanges = result
    }
    return result
  }

  /// Reads one changed file's diff (`mode`: `"unstaged"`, `"staged"`, or `"branch"`).
  func loadFileDiff(path: String, mode: String) async throws -> FileDiff {
    let conn = try requireActiveConnection()
    return try await conn.sendDecodableCommand(
      action: "git.getFile",
      args: ["path": path, "mode": mode],
      as: FileDiff.self
    )
  }

  /// Reads one changed file's unified patch (`mode`: `"unstaged"`, `"staged"`, or `"branch"`),
  /// preserving whether the host truncated the patch.
  func loadFilePatch(path: String, mode: String) async throws -> LaneShareGuestFilePatch {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getFilePatch", args: ["path": path, "mode": mode])
    if let text = raw as? String {
      return LaneShareGuestFilePatch(patch: text, isTruncated: false)
    }
    if let dict = raw as? [String: Any] {
      let patch = (dict["patch"] as? String) ?? ""
      let isTruncated = (dict["isTruncated"] as? Bool) ?? ((dict["isTruncated"] as? NSNumber)?.boolValue ?? false)
      return LaneShareGuestFilePatch(patch: patch, isTruncated: isTruncated)
    }
    return LaneShareGuestFilePatch(patch: "", isTruncated: false)
  }

  @discardableResult
  func loadRecentCommits(limit: Int = 30, skip: Int = 0) async throws -> [GitCommitSummary] {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw = try await conn.sendCommand(action: "git.listRecentCommits", args: ["limit": limit, "skip": skip])
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any], let arr = dict["commits"] as? [Any] {
      items = arr
    } else {
      items = []
    }
    let decoded: [GitCommitSummary] = items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: GitCommitSummary.self)
      } catch {
        laneShareGuestStoreLog.warning("loadRecentCommits decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
    if skip == 0, activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn {
      recentCommits = decoded
    }
    return decoded
  }

  func loadCommitFiles(commitSha: String) async throws -> [FileChange] {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.listCommitFiles", args: ["commitSha": commitSha])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["files"] as? [Any]) ?? []
    return items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: FileChange.self)
      } catch {
        laneShareGuestStoreLog.warning("loadCommitFiles decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  func loadCommitMessage(commitSha: String) async throws -> String {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getCommitMessage", args: ["commitSha": commitSha])
    if let text = raw as? String { return text }
    if let dict = raw as? [String: Any], let msg = dict["message"] as? String { return msg }
    return ""
  }

  func loadFileHistory(path: String, limit: Int = 20) async throws -> [GitFileHistoryEntry] {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getFileHistory", args: ["path": path, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["entries"] as? [Any]) ?? []
    return items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: GitFileHistoryEntry.self)
      } catch {
        laneShareGuestStoreLog.warning("loadFileHistory decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  @discardableResult
  func loadPullRequest() async throws -> PrSummary? {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw = try await conn.sendCommand(action: "prs.getForLane")
    let stillActive = activeGrantId == expectedGrantId && accountEpoch == epoch && activeConnection === conn
    if raw is NSNull {
      if stillActive { lanePr = nil }
      return nil
    }
    if let dict = raw as? [String: Any], let nested = dict["pr"] {
      if nested is NSNull {
        if stillActive { lanePr = nil }
        return nil
      }
      do {
        let pr = try LaneShareGuestConnection.decode(nested, as: PrSummary.self)
        if stillActive { lanePr = pr }
        return pr
      } catch {
        laneShareGuestStoreLog.warning("loadPullRequest nested pr decode failed: \(error.localizedDescription, privacy: .public)")
        if stillActive { lanePr = nil }
        return nil
      }
    }
    do {
      let pr = try LaneShareGuestConnection.decode(raw, as: PrSummary.self)
      if stillActive { lanePr = pr }
      return pr
    } catch {
      laneShareGuestStoreLog.warning("loadPullRequest decode failed: \(error.localizedDescription, privacy: .public)")
      if stillActive { lanePr = nil }
      return nil
    }
  }

  // MARK: - Files (`file_request`)

  @discardableResult
  func loadFileTree(parentPath: String = "", depth: Int = 2) async throws -> [FileTreeNode] {
    let conn = try requireActiveConnection()
    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw = try await conn.fileRequest(action: "listTree", args: ["parentPath": parentPath, "depth": depth])
    let nodes = Self.decodeFileTreeNodes(raw)
    if parentPath.isEmpty, activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn {
      fileTree = nodes
    }
    return nodes
  }

  func listFileTreeChildren(parentPath: String, offset: Int = 0, limit: Int = 200) async throws -> [FileTreeNode] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(
      action: "listTreeChildren",
      args: ["parentPath": parentPath, "offset": offset, "limit": limit]
    )
    return Self.decodeFileTreeNodes(raw)
  }

  func readFile(path: String) async throws -> SyncFileBlob {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "readFile", args: ["path": path])
    return try LaneShareGuestConnection.decode(raw, as: SyncFileBlob.self)
  }

  func readFileRange(path: String, offset: Int, length: Int) async throws -> SyncFileRangeResult {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(
      action: "readFileRange",
      args: ["path": path, "offset": offset, "length": length]
    )
    return try LaneShareGuestConnection.decode(raw, as: SyncFileRangeResult.self)
  }

  func quickOpenFiles(query: String, limit: Int = 40) async throws -> [LaneShareGuestQuickOpenEntry] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "quickOpen", args: ["query": query, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["entries"] as? [Any]) ?? ((raw as? [String: Any])?["files"] as? [Any]) ?? []
    return items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: LaneShareGuestQuickOpenEntry.self)
      } catch {
        laneShareGuestStoreLog.warning("quickOpenFiles decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  func searchFiles(query: String, limit: Int = 100) async throws -> [LaneShareGuestFileSearchMatch] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "searchText", args: ["query": query, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["matches"] as? [Any]) ?? ((raw as? [String: Any])?["results"] as? [Any]) ?? []
    return items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: LaneShareGuestFileSearchMatch.self)
      } catch {
        laneShareGuestStoreLog.warning("searchFiles decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  // MARK: - CLI Terminal Sessions

  func selectTerminalSession(_ sessionId: String?) {
    if let previous = activeTerminalSessionId, previous != sessionId {
      activeConnection?.unsubscribeTerminal(sessionId: previous)
    }
    activeTerminalSessionId = sessionId
    guard let sessionId else { return }
    activeConnection?.subscribeTerminal(sessionId: sessionId)
  }

  @discardableResult
  func startCliSession(
    provider: String? = nil,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil,
    initialInput: String? = nil,
    title: String? = nil
  ) async throws -> LaneShareGuestSession {
    let conn = try requireActiveConnection()
    var args: [String: Any] = [:]
    if let provider, !provider.isEmpty { args["provider"] = provider }
    if let modelId, !modelId.isEmpty { args["modelId"] = modelId }
    if let reasoningEffort, !reasoningEffort.isEmpty { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !permissionMode.isEmpty { args["permissionMode"] = permissionMode }
    if let initialInput, !initialInput.isEmpty { args["initialInput"] = initialInput }
    if let title, !title.isEmpty { args["title"] = title }

    let expectedGrantId = activeGrantId
    let epoch = accountEpoch
    let raw = try await conn.sendCommand(action: "work.startCliSession", args: args)
    let dict = raw as? [String: Any]
    let sessionId = (dict?["id"] as? String) ?? (dict?["sessionId"] as? String)
    guard let sessionId, !sessionId.isEmpty else {
      throw LaneShareGuestDirectoryError(code: "command_failed", message: "The owner's computer did not start the CLI session.")
    }
    var refreshed: [LaneShareGuestSession] = []
    do {
      refreshed = try await conn.refreshSessions()
    } catch {
      laneShareGuestStoreLog.warning("startCliSession refreshSessions failed: \(error.localizedDescription, privacy: .public)")
    }
    let fallback = LaneShareGuestSession(
      sessionId: sessionId,
      laneId: conn.laneId,
      kind: .cli,
      title: title ?? "CLI",
      status: "running",
      active: true,
      toolType: provider,
      parentSessionId: nil,
      startedAt: nil,
      modelId: modelId,
      permissionMode: permissionMode
    )
    guard activeGrantId == expectedGrantId, accountEpoch == epoch, activeConnection === conn else {
      return fallback
    }
    if let found = refreshed.first(where: { $0.sessionId == sessionId }) {
      selectTerminalSession(found.sessionId)
      return found
    }
    conn.registerLocalSession(fallback)
    selectTerminalSession(fallback.sessionId)
    return fallback
  }

  /// Sends one plain-text line to an open CLI session, respecting `cliTyping.available`.
  func sendTerminalLine(sessionId: String, line: String) async throws {
    guard cliTyping.available else {
      throw LaneShareGuestDirectoryError(
        code: "lane_share_cli_typing_unavailable",
        message: "Typing into a CLI is not available on a shared lane of this computer."
      )
    }
    let conn = try requireActiveConnection()
    try await conn.sendTerminalLine(sessionId: sessionId, line: line)
    await refreshGuestState()
  }

  // MARK: - Helpers

  private static func decodeFileTreeNodes(_ raw: Any) -> [FileTreeNode] {
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any],
              let arr = (dict["nodes"] as? [Any]) ?? (dict["entries"] as? [Any]) ?? (dict["children"] as? [Any]) {
      items = arr
    } else {
      items = []
    }
    return items.compactMap { item in
      do {
        return try LaneShareGuestConnection.decode(item, as: FileTreeNode.self)
      } catch {
        laneShareGuestStoreLog.warning("decodeFileTreeNodes decode failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }
}
