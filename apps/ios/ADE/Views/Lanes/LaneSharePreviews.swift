import SwiftUI
import UIKit

#if DEBUG
enum LaneSharePreviewFixtures {
  static let now = Date().timeIntervalSince1970 * 1000

  static var shares: [LaneShareGivenEntry] {
    var collaborate = LaneSharePreset.collaborate.rights
    collaborate.limits.endsAt = now + 6 * 86_400_000
    var maya = LaneShareGivenEntry(
      grantId: "ls_00000000000000000000000000000001", laneId: "lane-1", receiverEmail: "maya@orbit.dev",
      state: "active", endsAt: collaborate.limits.endsAt, link: "https://ade-app.dev/open?type=lane-share&id=ls_1",
      rights: collaborate, usage: LaneShareUsage(total: 31, today: 12, messagesLeftToday: 38, messagesLeftTotal: nil, dailyResetAt: nil),
      connectedDevices: 1
    )
    maya.receiverLabel = "Maya Okafor"
    var theo = LaneShareGivenEntry(
      grantId: "ls_00000000000000000000000000000003", laneId: "lane-1", receiverEmail: "theo@lindqvist.io",
      state: "active", rights: LaneSharePreset.suggest.rights
    )
    theo.receiverLabel = "Theo Lindqvist"
    theo.lastSeenAt = now - 3 * 3_600_000
    var priya = LaneShareGivenEntry(
      grantId: "ls_00000000000000000000000000000002", laneId: "lane-1", receiverEmail: nil,
      state: "pending", inviteExpiresAt: now + 19 * 3_600_000, link: "https://ade-app.dev/open?type=lane-share&id=ls_2",
      rights: LaneSharePreset.watch.rights, usage: LaneShareUsage(total: 0, today: 0, messagesLeftToday: nil, messagesLeftTotal: nil, dailyResetAt: nil)
    )
    priya.receiverGithubLogin = "priya-r"
    return [maya, theo, priya]
  }

  static let requests: [LaneShareRequest] = [
    LaneShareRequest(
      id: "lr_00000000000000000000000000000001", laneId: "lane-1", laneLabel: "checkout-redesign", projectLabel: "storefront",
      wantedPreset: "suggest", createdAt: now - 7 * 60_000, requesterLabel: "Jordan Avery", requesterEmail: "jordan@avery.studio",
      note: "Reviewing the checkout flow before Friday's demo."
    ),
  ]

  static let links = LaneShareLinks(
    knock: LaneShareLink(id: "lk_00000000000000000000000000000001", kind: "knock", preset: "suggest", url: "https://ade-app.dev/open?type=lane-share-link&id=lk_00000000000000000000000000000001")
  )

  static let target = LaneShareTarget(
    machine: ProjectCopyMachine(id: "", name: "Mac Studio", projectId: nil, rootPath: nil),
    laneId: "lane-1",
    navigationLaneId: "lane-1",
    laneName: "checkout-redesign"
  )

  @MainActor
  static func model() -> LaneShareSheetModel {
    LaneShareSheetModel(
      target: target,
      sync: SyncMenuSafePublisher.shared.service,
      list: LaneShareListResult(shares: shares, cliTyping: LaneShareCliTyping(available: true, reason: nil)),
      requests: requests,
      links: links,
      frozen: true
    )
  }

  /// Settings › Sharing across two computers.
  @MainActor
  static func sharingPage() -> (SharingEverywhereStore, [ProjectCopyMachine]) {
    let studio = target.machine
    let laptop = ProjectCopyMachine(id: "fleet-laptop", name: "MacBook Air", projectId: "p", rootPath: nil)
    var studioShares = shares
    for index in studioShares.indices { studioShares[index].laneLabel = "checkout-redesign" }
    let laptopShare = LaneShareGivenEntry(
      grantId: "ls_00000000000000000000000000000009", laneId: "lane-9", receiverEmail: "jo@example.com",
      state: "active", laneLabel: "perf-pass", rights: LaneSharePreset.comment.rights
    )
    let store = SharingEverywhereStore(
      machines: [studio, laptop],
      reads: [
        "": .init(value: LaneShareListResult(shares: studioShares), done: true),
        "fleet-laptop": .init(value: LaneShareListResult(shares: [laptopShare]), done: true),
      ],
      requests: requests.map { .init(machine: studio, request: $0) } + [
        .init(machine: laptop, request: LaneShareRequest(
          id: "lr_00000000000000000000000000000002", kind: "upgrade", laneId: "lane-9", laneLabel: "perf-pass",
          wantedPreset: "collaborate", createdAt: now - 52 * 60_000, requesterLabel: "Jo Park", requesterEmail: "jo@example.com"
        )),
      ],
      frozen: true
    )
    return (store, [studio, laptop])
  }
}

/// Fixture screens for the simulator:
///
///     xcrun simctl launch <udid> com.ade.ios -adePreviewScreen duo-lane-share
enum LaneSharePreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    switch name {
    case "duo-lane-share":
      return AnyView(LaneShareSheetFixture())
    case "duo-lane-share-person":
      return AnyView(NavigationStack {
        LaneSharePersonScreen(model: LaneSharePreviewFixtures.model(), grantId: "ls_00000000000000000000000000000001")
      })
    case "duo-lane-share-pending":
      return AnyView(NavigationStack {
        LaneSharePersonScreen(model: LaneSharePreviewFixtures.model(), grantId: "ls_00000000000000000000000000000002")
      })
    case "duo-lane-share-more":
      return AnyView(LaneShareRightsFixture())
    case "duo-settings-sharing":
      let (store, machines) = LaneSharePreviewFixtures.sharingPage()
      return AnyView(NavigationStack {
        SettingsSharingPage(syncService: SyncMenuSafePublisher.shared.service, store: store, machines: machines)
      })
    case "duo-lane-share-header":
      return AnyView(LaneShareHeaderFixture())
    default:
      return nil
    }
  }
}

/// The sheet as the app shows it: an inspector over a lane, a pane on the
/// right on a wide screen (iPad, the Duo's inner screen) and a sheet from the
/// bottom on a narrow one (a phone, the Duo's outer screen).
private struct LaneShareSheetFixture: View {
  @State private var model = LaneSharePreviewFixtures.model()
  var body: some View {
    NavigationStack {
      List {
        Section("Chats") {
          Label("Checkout flow polish", systemImage: "bubble.left.and.bubble.right")
          Label("Stripe webhooks retry", systemImage: "bubble.left.and.bubble.right")
        }
        Section("Changes") {
          Label("12 files changed", systemImage: "doc.on.doc")
        }
      }
      .navigationTitle("checkout-redesign")
    }
    .inspector(isPresented: .constant(true)) {
      LaneShareSheet(target: LaneSharePreviewFixtures.target, model: model)
        .inspectorColumnWidth(min: 340, ideal: 390, max: 460)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
  }
}

private struct LaneShareRightsFixture: View {
  @State private var rights = LaneSharePreset.collaborate.rights
  var body: some View {
    NavigationStack {
      LaneShareRightsEditor(rights: $rights, cliTyping: LaneShareCliTyping(available: true, reason: nil))
    }
  }
}

/// The chat header mark: shared, and shared with a guest here now.
private struct LaneShareHeaderFixture: View {
  var body: some View {
    NavigationStack {
      List {
        Section("Shared, nobody here") {
          HStack { Text("checkout-redesign"); Spacer(); LaneShareHeaderButton(state: .init(target: LaneSharePreviewFixtures.target, people: 2, present: false)) }
        }
        Section("A guest is here now") {
          HStack { Text("checkout-redesign"); Spacer(); LaneShareHeaderButton(state: .init(target: LaneSharePreviewFixtures.target, people: 2, present: true)) }
        }
      }
      .navigationTitle("Chat header")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          LaneShareHeaderButton(state: .init(target: LaneSharePreviewFixtures.target, people: 2, present: true), inToolbar: true)
        }
      }
    }
  }
}

#Preview("Share sheet") {
  Color.clear.sheet(isPresented: .constant(true)) {
    LaneShareSheet(target: LaneSharePreviewFixtures.target, model: LaneSharePreviewFixtures.model())
  }
}

#Preview("Person") {
  let model = LaneSharePreviewFixtures.model()
  return NavigationStack {
    LaneSharePersonScreen(model: model, grantId: "ls_00000000000000000000000000000001")
  }
}

#Preview("More options") {
  NavigationStack {
    LaneShareRightsEditor(rights: .constant(LaneSharePreset.collaborate.rights), cliTyping: nil)
  }
}
#endif
