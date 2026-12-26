#if DEBUG
import SwiftUI

/// Fixtures for a DAEX Cloud Mac a chat borrowed: the delete questions that
/// name it. `duo-cloud-borrowed-lane` and `duo-cloud-borrowed-lanes` open the
/// Lanes tab's delete sheets; every other delete question shows it with the
/// launch argument below over that screen's own fixture.
enum CloudBorrowedPreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    let lanes = DuoSplitFixtureData.lanes
    switch name {
    case "duo-cloud-borrowed-lane":
      return screen(lane: lanes[1]) {
        LaneManageSheet(snapshot: lanes[1], allLaneSnapshots: lanes, onComplete: {})
      }
    case "duo-cloud-borrowed-lanes":
      return screen(lane: lanes[1]) {
        LaneBatchManageSheet(snapshots: [lanes[1], lanes[2]], onComplete: {})
      }
    default:
      return nil
    }
  }

  @MainActor
  private static func screen<Sheet: View>(lane: LaneListSnapshot, @ViewBuilder sheet: @escaping () -> Sheet) -> AnyView {
    AnyView(
      ADEColor.pageBackground.ignoresSafeArea()
        .sheet(isPresented: .constant(true), content: sheet)
        .onAppear { seed(chatId: "preview-borrowing-chat", laneId: lane.lane.id) }
    )
  }

  /// A Mac that is on, borrowed by `chatId`, whose saved copy says it is in `laneId`, on the cloud computer `computerId`.
  @MainActor
  static func seed(chatId: String, laneId: String?, computerId: String = "preview-lane-computer", instanceId: String = "mac0borrowed") {
    let sync = SyncMenuSafePublisher.shared.service
    let now = Date().timeIntervalSince1970 * 1000
    let mac = #"{"id":"\#(instanceId)","name":"DAEX Cloud Mac","status":"running","pastDue":false,"type":"mac","os":"mac","mac":{"state":"running","since":\#(now - 600_000),"drive":{"sizeGb":20,"usedGb":7.5}},"resources":{"cpu":6,"memory":8,"disk":20},"metadata":{},"runnerChatId":"\#(chatId)","runnerProjectOrigin":"github.com/octocat/hello-world","runnerChatInstanceIds":\#(laneId == nil ? "[]" : #"["\#(computerId)"]"#)}"#
    if let decoded = try? JSONDecoder().decode(CloudServerInstance.self, from: Data(mac.utf8)) {
      sync.cloudServerInstances = sync.cloudServerInstances.filter { $0.id != decoded.id } + [decoded]
    }
    guard let laneId else { return }
    let row = #"{"machineKey":"mk-borrowed-preview","chatId":"\#(chatId)","title":"Photo roulette","laneId":"\#(laneId)","status":"idle","provider":"claude","projectKey":"github.com/octocat/hello-world","lastSeq":1,"updatedAt":\#(now)}"#
    if let decoded = try? JSONDecoder().decode(CloudSavedChatRow.self, from: Data(row.utf8)) {
      sync.cloudSavedChats.append(decoded)
    }
  }
}

/// `-adePreviewBorrowed <chat id>[:<lane id>[:<computer id>]]`: this fixture chat (in this
/// lane, on this cloud computer) borrowed a Mac. `-adePreviewActions <a,b>`: the actions the fixture's
/// computer supports. Both after the fixture seeded itself.
struct CloudBorrowedPreviewSeed: ViewModifier {
  func body(content: Content) -> some View {
    content.task {
      let defaults = UserDefaults.standard
      let borrowed = defaults.string(forKey: "adePreviewBorrowed")?.split(separator: ":").map(String.init) ?? []
      let actions = defaults.string(forKey: "adePreviewActions")?.split(separator: ",").map(String.init) ?? []
      guard !borrowed.isEmpty || !actions.isEmpty else { return }
      try? await Task.sleep(for: .seconds(1))
      if let chatId = borrowed.first {
        CloudBorrowedPreviews.seed(chatId: chatId, laneId: borrowed.dropFirst().first, computerId: borrowed.count > 2 ? borrowed[2] : "preview-lane-computer")
      }
      if !actions.isEmpty {
        SyncMenuSafePublisher.shared.service.seedRemoteCommandActionsForPreview(actions)
      }
    }
  }
}
#endif
