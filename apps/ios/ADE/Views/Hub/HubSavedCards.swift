import Foundation
import UIKit

/// The Hub's cards on disk, one file per owner, so a launch after iOS ended
/// the app opens on them (`HubCardsModel`).
///
/// It is what the last builds drew, not a source: the first builds of the new
/// launch replace it. It holds names, counts and the newest chats' titles, no
/// message text.
struct HubSavedCards: Codable {
  static let currentVersion = 1

  struct Lane: Codable {
    var lane: RemoteRosterLane
    var chats: [RemoteRosterChat]
  }

  struct Card: Codable {
    var project: MobileProjectSummary
    var isActive: Bool
    var laneCount: Int
    var chatCount: Int
    var attentionCount: Int
    var runningCount: Int
    var olderChatCount: Int
    var note: String?
    var counts: [HubStateCount]
    var lanes: [Lane]
  }

  /// The chat that was open over the Hub.
  struct OpenChat: Codable {
    var project: MobileProjectSummary
    var lane: RemoteRosterLane?
    var chat: RemoteRosterChat
    var machineKey: String?
  }

  /// How the person left the Hub. Used only for as long as the app reopens
  /// where it was left (`AppRestorationStore.window`).
  struct Place: Codable {
    var rosterFilter: String
    var agentFilter: String?
    var search: String
    var y: Double
    var width: Double
    var length: CGFloat
    var openChat: OpenChat?
  }

  var version = HubSavedCards.currentVersion
  var savedAt: Date
  var cards: [Card]
  var duplicates: [Card]
  /// Card id -> the account project it shows, and the one it is a second
  /// folder of.
  var accountIds: [String: String]
  var duplicateOf: [String: String]
  var accountOnlyIds: [String]
  var identities: [String: String]
  var placeLines: [String: String]
  var projectOwners: [String: HubRemoteOwner]
  var projectLocations: [String: [HubRemoteOwner]]
  var chatOwners: [String: HubRemoteOwner]
  var hidden: [HubHiddenEntry]
  var filterCounts: [String: Int]
  var agentCounts: [String: Int]
  var layoutKey: String?
  var focusedKey: String?
  /// The computers that were live: the launch waits for their answers.
  var computers: [String]
  var place: Place

  // MARK: Making

  /// Icons larger than this are left out: the file is read before the first
  /// frame.
  private static let maxIconBytes = 64 * 1024
  /// Rows kept past the newest one of each state in each card.
  private static let maxExtraRows = 60

  static func trimmed(_ project: MobileProjectSummary, keepsIcon: Bool) -> MobileProjectSummary {
    guard let icon = project.iconDataUrl, !keepsIcon || icon.utf8.count > maxIconBytes else { return project }
    var project = project
    project.iconDataUrl = nil
    return project
  }

  static func trimmed(_ owner: HubRemoteOwner) -> HubRemoteOwner {
    HubRemoteOwner(machineKey: owner.machineKey, project: trimmed(owner.project, keepsIcon: false), lane: owner.lane)
  }

  static func trimmed(_ chat: RemoteRosterChat) -> RemoteRosterChat {
    var chat = chat
    chat.preview = nil
    chat.launchRail = nil
    return chat
  }

  /// The chats worth a row at the next launch: the newest of each state in
  /// each card (a filter needs one to keep its card), then the ones that need
  /// the person or run, then the newest.
  static func chatsToKeep(in presentations: [HubProjectPresentation]) -> Set<String> {
    var kept = Set<String>()
    var rest: [(rank: Int, at: String, id: String)] = []
    for presentation in presentations {
      var seen = Set<ActivityBoardColumn>()
      let rows = presentation.lanes.flatMap(\.rows).sorted { ($0.chat.lastActivityAt ?? "") > ($1.chat.lastActivityAt ?? "") }
      for row in rows {
        let column = row.boardState.column
        if seen.insert(column).inserted {
          kept.insert(row.chat.id)
        } else {
          rest.append((column == .needsYou || column == .working ? 0 : 1, row.chat.lastActivityAt ?? "", row.chat.id))
        }
      }
    }
    rest.sort { $0.rank != $1.rank ? $0.rank < $1.rank : $0.at > $1.at }
    for row in rest.prefix(maxExtraRows) { kept.insert(row.id) }
    return kept
  }
}

extension HubSavedCards.Card {
  init(_ presentation: HubProjectPresentation, keeping chats: Set<String>) {
    self.init(
      project: HubSavedCards.trimmed(presentation.project, keepsIcon: true),
      isActive: presentation.isActive,
      laneCount: presentation.laneCount,
      chatCount: presentation.chatCount,
      attentionCount: presentation.attentionCount,
      runningCount: presentation.runningCount,
      olderChatCount: presentation.olderChatCount,
      note: presentation.metaLineIsNote ? presentation.metaLine : nil,
      counts: presentation.stateCounts,
      lanes: presentation.lanes.compactMap { lane in
        let rows = lane.rows.filter { chats.contains($0.chat.id) }
        guard !rows.isEmpty else { return nil }
        return HubSavedCards.Lane(lane: lane.lane, chats: rows.map { HubSavedCards.trimmed($0.chat) })
      }
    )
  }

  func presentation(name: String?, icon: String?) -> HubProjectPresentation {
    var project = project
    if let name { project.displayName = name }
    project.iconDataUrl = icon
    return HubProjectPresentation(
      project: project,
      isActive: isActive,
      isSwitching: false,
      isLoading: false,
      laneCount: laneCount,
      chatCount: chatCount,
      lanes: lanes.map { saved in
        HubLanePresentation(
          lane: saved.lane,
          rows: saved.chats.map { HubChatRowPresentation.make(chat: $0, lane: saved.lane) },
          totalCount: saved.chats.count
        )
      },
      attentionCount: attentionCount,
      runningCount: runningCount,
      olderChatCount: olderChatCount,
      note: note,
      stateCounts: counts
    )
  }
}

/// The files of `HubSavedCards`. Writes and deletes run on one queue in the
/// order they were asked for, so a purge also removes what a save just before
/// it wrote.
enum HubSavedCardsStore {
  private static let queue = DispatchQueue(label: "com.ade.hub-cards", qos: .userInitiated)

  private static var directory: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("ADE", isDirectory: true)
      .appendingPathComponent("hub-cards", isDirectory: true)
  }

  /// The cards this launch opens the Hub on, by scope (`preload`).
  private static let launchRead = LaunchRead<HubSavedCards>()

  /// A launch that lands on the Hub reads its cards while the scene is built.
  static func preload(scope: String) {
    #if DEBUG
    // A fixture screen never opens on a real owner's cards.
    if ADEPreviewScreen.requested != nil { return }
    #endif
    launchRead.start(scope) { readFile(scope: scope) }
  }

  /// For the Hub's first frame: it waits here for what is left of the read.
  static func read(scope: String) -> HubSavedCards? {
    launchRead.take(scope) ?? readFile(scope: scope)
  }

  private static func readFile(scope: String) -> HubSavedCards? {
    guard let url = url(for: scope), let data = try? Data(contentsOf: url),
          let saved = try? JSONDecoder().decode(HubSavedCards.self, from: data),
          saved.version == HubSavedCards.currentVersion
    else { return nil }
    return saved
  }

  /// iOS keeps the app running until the file is written.
  @MainActor
  static func writeBeforeSuspension(_ saved: HubSavedCards, scope: String) {
    var taskId = UIBackgroundTaskIdentifier.invalid
    taskId = UIApplication.shared.beginBackgroundTask(withName: "ade.hub.save") {
      UIApplication.shared.endBackgroundTask(taskId)
      taskId = .invalid
    }
    launchRead.drop()
    queue.async { write(saved, scope: scope) }
    Task { @MainActor in
      await withCheckedContinuation { written in
        queue.async { written.resume() }
      }
      if taskId != .invalid {
        UIApplication.shared.endBackgroundTask(taskId)
        taskId = .invalid
      }
    }
  }

  /// Nothing is on disk, or on its way from it, when this returns.
  static func removeAll() {
    launchRead.drop()
    queue.sync {
      guard let directory else { return }
      try? FileManager.default.removeItem(at: directory)
    }
  }

  private static func write(_ saved: HubSavedCards, scope: String) {
    guard var directory, let url = url(for: scope), let data = try? JSONEncoder().encode(saved) else { return }
    if !FileManager.default.fileExists(atPath: directory.path) {
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? directory.setResourceValues(values)
    }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  /// `scope` names an account or a computer: hashed.
  private static func url(for scope: String) -> URL? {
    directory?.appendingPathComponent("\(DpopKeyService.sha256Hex(scope)).json")
  }
}
