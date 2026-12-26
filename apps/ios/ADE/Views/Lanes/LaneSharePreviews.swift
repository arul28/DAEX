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

  /// The main checkout, for its inline Collaborate note.
  static let primaryTarget = LaneShareTarget(
    machine: ProjectCopyMachine(id: "", name: "Mac Studio", projectId: nil, rootPath: nil),
    laneId: "lane-main",
    navigationLaneId: "lane-main",
    laneName: "main",
    isPrimary: true
  )

  @MainActor
  static func primaryModel() -> LaneShareSheetModel {
    let model = LaneShareSheetModel(
      target: primaryTarget,
      sync: SyncMenuSafePublisher.shared.service,
      list: LaneShareListResult(shares: [], cliTyping: LaneShareCliTyping(available: true, reason: nil)),
      links: LaneShareLinks(),
      frozen: true
    )
    model.newRights = LaneSharePreset.collaborate.rights
    return model
  }

  static let linkVisit = LaneShareLinkVisit(
    kind: "knock", state: "open", giverLabel: "Harris Lee", projectLabel: "finance-app",
    laneLabel: "quarterly-close", preset: "suggest"
  )

  /// A Collaborate link, for the warm pass.
  static let collaborateVisit = LaneShareLinkVisit(
    kind: "once", state: "open", giverLabel: "Harris Lee", projectLabel: "finance-app",
    laneLabel: "quarterly-close", preset: "collaborate"
  )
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
      return AnyView(NavigationStack {
        SettingsSharingPage(syncService: SyncMenuSafePublisher.shared.service)
      })
    case "duo-lane-share-primary":
      return AnyView(LaneShareSheet(target: LaneSharePreviewFixtures.primaryTarget, model: LaneSharePreviewFixtures.primaryModel()))
    case "lane-share-link-sheet", "duo-lane-share-link":
      return AnyView(Color.clear.sheet(isPresented: .constant(true)) {
        LaneShareLinkSheet(item: .preview(LaneSharePreviewFixtures.linkVisit))
      })
    case "duo-lane-share-header":
      return AnyView(LaneShareHeaderFixture())
    case "lane-share-role-picker", "duo-lane-share-role-picker":
      return AnyView(LaneShareRolePickerFixture())
    case "duo-lane-share-guest-comments":
      return AnyView(LaneShareGuestCommentsFixture())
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

/// The shared role control, live: tap a segment to watch the thumb spring.
private struct LaneShareRolePickerFixture: View {
  @State private var role: LaneShareRole? = .feedback
  var body: some View {
    NavigationStack {
      List {
        Section {
          LaneShareRolePicker(selection: $role)
        } header: {
          Text("Access")
        }
        Section {
          LaneShareRolePicker(selection: $role, disabled: true)
        } header: {
          Text("Disabled")
        }
        Section {
          HStack(spacing: 8) {
            LaneShareWaitingChip(count: 2)
            LaneSharePresenceDot()
            LaneSharePresenceDot(live: false)
          }
        } header: {
          Text("Presence")
        }
      }
      .navigationTitle("Role control")
    }
  }
}

/// A guest's comments on one reply. Swipe one for Edit and Delete.
private struct LaneShareGuestCommentsFixture: View {
  private static let sessionId = "preview-guest-chat"

  var body: some View {
    Color.clear
      .onAppear {
        LaneShareGuestStore.shared.setHostComments([
          ("1", "Can the total stay visible while I type?", true),
          ("2", "Keep the old button colour for now.", false),
        ].map { id, body, included in
          ChatThreadComment(
            id: id,
            sessionId: Self.sessionId,
            messageKey: "item:turn-1:a1",
            messageExcerpt: "The checkout now",
            anchor: .text(quote: "The checkout now", prefix: "", suffix: ""),
            body: body,
            includeInNextSend: included,
            createdAt: "2026-12-01T10:00:00Z",
            updatedAt: "2026-12-01T10:00:00Z"
          )
        }, sessionId: Self.sessionId)
      }
      .sheet(isPresented: .constant(true)) {
        LaneShareGuestCommentsSheet(
          sessionId: Self.sessionId,
          message: LaneShareGuestTranscriptItem(
            id: "a1",
            kind: .assistant,
            text: "The checkout now shows the total next to the pay button, and the address form saves as you type.",
            commentKey: "item:turn-1:a1"
          )
        )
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

#Preview("Main checkout") {
  Color.clear.sheet(isPresented: .constant(true)) {
    LaneShareSheet(target: LaneSharePreviewFixtures.primaryTarget, model: LaneSharePreviewFixtures.primaryModel())
  }
}

#Preview("Link visit") {
  Color.clear.sheet(isPresented: .constant(true)) {
    LaneShareLinkSheet(item: .preview(LaneSharePreviewFixtures.linkVisit))
  }
}

#Preview("Link visit, dark") {
  Color.clear.sheet(isPresented: .constant(true)) {
    LaneShareLinkSheet(item: .preview(LaneSharePreviewFixtures.collaborateVisit))
  }
  .preferredColorScheme(.dark)
}

#Preview("Role control") {
  LaneShareRolePickerFixture()
}

#Preview("Role control, dark") {
  LaneShareRolePickerFixture()
    .preferredColorScheme(.dark)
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
