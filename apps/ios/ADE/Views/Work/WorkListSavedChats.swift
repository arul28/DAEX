import Foundation
import UIKit

/// What the computer said about each chat in a project's Work list (its model,
/// state and last activity), on disk for the first frame after a launch. The
/// phone's database does not have it, and the list is ordered by it: without
/// it a launch shows the rows in another order and moves them a moment later.
///
/// Writes and deletes run on one queue in the order they were asked for, so a
/// purge also removes what a save just before it wrote.
enum WorkListSavedChats {
  /// Rows past these open in the database's order.
  private static let maxChats = 400
  private static let maxProjects = 12

  private static let queue = DispatchQueue(label: "com.ade.work-list-chats", qos: .userInitiated)
  /// Read ahead of the first frame. Only on `queue`.
  nonisolated(unsafe) private static var preloaded: [String: [String: AgentChatSessionSummary]] = [:]
  /// The lists shown since the last save, and the one shown last: a chat can
  /// stay open over it for many saves.
  @MainActor private static var shown: [String: WorkListMemory] = [:]
  @MainActor private static var lastScope: String?

  private static var directory: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("ADE", isDirectory: true)
      .appendingPathComponent("work-list", isDirectory: true)
  }

  /// `scope` names a computer and a project: hashed.
  private static func url(for scope: String) -> URL? {
    directory?.appendingPathComponent("\(DpopKeyService.sha256Hex(scope)).json")
  }

  /// Starts the read as the app launches, beside the rest of the launch.
  static func preload(scope: String) {
    queue.async { preloaded[scope] = load(scope) }
  }

  /// Nothing saved is an empty answer: the list then opens in the database's order.
  static func read(scope: String) -> [String: AgentChatSessionSummary] {
    queue.sync { preloaded.removeValue(forKey: scope) ?? load(scope) }
  }

  @MainActor
  static func note(_ list: WorkListMemory, scope: String) {
    shown[scope] = list
    lastScope = scope
  }

  /// The app leaves the screen: iOS may end it from here on, and keeps it
  /// running until the files are written. `live` is what the open chats
  /// heard since, which a list under them has not drawn.
  @MainActor
  static func saveBeforeSuspension(live: [String: AgentChatSessionSummary]) {
    guard !shown.isEmpty else { return }
    let lists = shown.mapValues { list in
      list.presentation.mergedSessions.lazy
        .compactMap { newer(live[$0.id], list.chatSummaries[$0.id]) }
        .prefix(maxChats)
        .map(trimmed)
    }
    shown = shown.filter { $0.key == lastScope }

    var taskId = UIBackgroundTaskIdentifier.invalid
    taskId = UIApplication.shared.beginBackgroundTask(withName: "ade.work-list.save") {
      UIApplication.shared.endBackgroundTask(taskId)
      taskId = .invalid
    }
    queue.async {
      for (scope, chats) in lists { write(Array(chats), scope: scope) }
      removeOldest()
      DispatchQueue.main.async {
        guard taskId != .invalid else { return }
        UIApplication.shared.endBackgroundTask(taskId)
        taskId = .invalid
      }
    }
  }

  /// Nothing is on disk when this returns.
  @MainActor
  static func removeAll() {
    shown.removeAll()
    lastScope = nil
    clearWorkTimelineMemos()
    clearWorkErrorAndMessageMemos()
    queue.sync {
      preloaded.removeAll()
      guard let directory else { return }
      try? FileManager.default.removeItem(at: directory)
    }
  }

  private static func newer(
    _ live: AgentChatSessionSummary?, _ listed: AgentChatSessionSummary?
  ) -> AgentChatSessionSummary? {
    guard let live, let listed else { return live ?? listed }
    // An answered question clears the open chat's copy without new activity.
    return live.lastActivityAt >= listed.lastActivityAt ? live : listed
  }

  /// The settings a chat's own page reads are large, and no row shows them.
  private static func trimmed(_ chat: AgentChatSessionSummary) -> AgentChatSessionSummary {
    var chat = chat
    chat.cursorModeSnapshot = nil
    chat.cursorConfigValues = nil
    chat.acpConfigSnapshot = nil
    chat.computerUse = nil
    chat.completion = nil
    return chat
  }

  private static func load(_ scope: String) -> [String: AgentChatSessionSummary] {
    guard let url = url(for: scope), let data = try? Data(contentsOf: url),
          let chats = try? JSONDecoder().decode([AgentChatSessionSummary].self, from: data)
    else { return [:] }
    return Dictionary(chats.map { ($0.sessionId, $0) }, uniquingKeysWith: { first, _ in first })
  }

  private static func write(_ chats: [AgentChatSessionSummary], scope: String) {
    guard var directory, let url = url(for: scope), let data = try? JSONEncoder().encode(chats) else { return }
    if !FileManager.default.fileExists(atPath: directory.path) {
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? directory.setResourceValues(values)
    }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  private static func removeOldest() {
    guard let directory,
          let files = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: [.contentModificationDateKey]
          ), files.count > maxProjects
    else { return }
    func savedAt(_ url: URL) -> Date {
      (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
    }
    for file in files.sorted(by: { savedAt($0) > savedAt($1) }).dropFirst(maxProjects) {
      try? FileManager.default.removeItem(at: file)
    }
  }
}
