import SwiftUI

// App-root host that presents every guest lane-sharing surface (`laneShareGuestHost()`):
// - `LaneShareLinkSheet` (knock link, one-time link, or direct invite)
// - `LaneShareGuestScreen` as a full-screen cover for the open shared lane
// - `LaneShareGuestApprovalToast` when an outgoing join request is approved

private struct LaneShareGuestCoverItem: Identifiable {
  let id: String
}

/// Opens a shared lane from a sheet or Settings: closes what covers the root
/// first, then presents the lane from the last sheet's `onDismiss` (a cover
/// presented into a closing sheet is dropped).
@MainActor
func laneShareEnterGuestLaneClosingSettings(_ grantId: String, sync: SyncService) {
  LaneShareGuestPresenter.shared.afterClosingRootSheets(sync: sync) {
    LaneShareGuestPresenter.shared.enterGuestLane(grantId: grantId)
  }
}

/// Root sheets report themselves to `LaneShareGuestPresenter`, so a guest
/// surface waits for the last one to finish closing.
extension View {
  /// Marks this as the content of a root sheet or cover named `name`; pair it
  /// with `onDismiss: { LaneShareGuestPresenter.shared.rootSheetDismissed(name) }`.
  /// `.onDisappear` marks the sheet as actively dismissing (keeping readiness
  /// blocked until `onDismiss` or its safety fallback clears it).
  @MainActor func laneShareRootSheet(_ name: String) -> some View {
    onAppear { LaneShareGuestPresenter.shared.rootSheetAppeared(name) }
      .onDisappear { LaneShareGuestPresenter.shared.rootSheetDisappeared(name) }
  }
}

private struct LaneShareGuestHost: ViewModifier {
  @EnvironmentObject private var accountService: AccountService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var presenter: LaneShareGuestPresenter { .shared }
  private var store: LaneShareGuestStore { .shared }
  private static let linkSheet = "lane-share-link"

  private var sheetItem: LaneShareGuestSheetItem? {
    if let token = presenter.pendingLinkToken { return .link(token) }
    if let grantId = presenter.pendingInviteGrantId { return .invite(grantId) }
    return nil
  }

  /// The account phase and the app coming to the front: each change reads the directory again.
  private var refreshKey: String {
    "\(accountService.phase)|\(accountService.identity?.userId ?? "")|\(scenePhase == .active)"
  }

  func body(content: Content) -> some View {
    content
      .sheet(item: Binding(
        get: { sheetItem },
        set: { next in
          guard next == nil else { return }
          presenter.dismissLink()
          presenter.dismissInvite()
        }
      ), onDismiss: { presenter.rootSheetDismissed(Self.linkSheet) }) { item in
        LaneShareLinkSheet(item: item)
          .laneShareRootSheet(Self.linkSheet)
      }
      .fullScreenCover(item: Binding(
        get: { presenter.activeGuestGrantId.map(LaneShareGuestCoverItem.init(id:)) },
        set: { if $0 == nil { presenter.dismissGuest() } }
      ), onDismiss: {
        if presenter.activeGuestGrantId == nil {
          store.closeGuestLane()
        }
        presenter.rootSheetDismissed(LaneShareGuestPresenter.guestLaneSheet)
      }) { cover in
        LaneShareGuestScreen(grantId: cover.id)
          .laneShareRootSheet(LaneShareGuestPresenter.guestLaneSheet)
      }
      .overlay(alignment: .top) {
        approvalBanner
          .animation(reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.86), value: store.approvedBanner)
      }
      .onAppear {
        if accountService.isSignedIn {
          presenter.attachHost(sync: syncPublishes.service)
        }
      }
      .onDisappear {
        presenter.detachHost()
      }
      .task(id: refreshKey) {
        if accountService.phase == .loading { return }
        store.syncAccountBoundary()
        guard accountService.isSignedIn else {
          presenter.detachHost()
          presenter.dismissAll()
          return
        }
        presenter.attachHost(sync: syncPublishes.service)
        guard scenePhase == .active else { return }
        await store.refreshAll(force: true)
        // While in front: a request waiting on someone is read every minute,
        // so its approval (and the Hub's pill) shows without a pull.
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(60))
          guard !Task.isCancelled else { return }
          await store.refreshAll(force: !store.pendingOutgoingRequests.isEmpty || store.actionNeededCount > 0)
        }
      }
  }

  @ViewBuilder
  private var approvalBanner: some View {
    if let banner = store.approvedBanner, presenter.activeGuestGrantId != banner.grantId {
      LaneShareGuestApprovalToast(
        banner: banner,
        onOpen: {
          store.dismissApprovedBanner()
          laneShareEnterGuestLaneClosingSettings(banner.grantId, sync: syncPublishes.service)
        },
        onDismiss: { store.dismissApprovedBanner() }
      )
      .padding(.horizontal, 20)
      .padding(.top, 8)
      .transition(.move(edge: .top).combined(with: .opacity))
      .task(id: banner.id) {
        try? await Task.sleep(for: .seconds(10))
        if store.approvedBanner?.id == banner.id { store.dismissApprovedBanner() }
      }
    }
  }
}

extension View {
  /// Presents the guest's link sheet, invite sheet and shared lane, and the
  /// approval banner; reads the directory on sign-in and coming to the front.
  func laneShareGuestHost() -> some View {
    modifier(LaneShareGuestHost())
  }
}

/// "✓ Harris let you into Finance", with Open, on faintly emerald glass.
private struct LaneShareGuestApprovalToast: View {
  let banner: LaneShareGuestApprovalBanner
  let onOpen: () -> Void
  let onDismiss: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var arrived = 0

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(ADEColor.success)
        .symbolEffect(.bounce, value: arrived)
        .accessibilityHidden(true)
      Text("\(StreamerMode.participant(banner.giverLabel)) let you into \(banner.laneLabel)")
        .font(.system(.footnote, design: .rounded).weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(2)
      Spacer(minLength: 4)
      Button(action: onOpen) {
        Text("Open")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 14)
          .frame(minHeight: 30)
          .background(ADEColor.accent, in: Capsule())
          .frame(minHeight: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Open \(banner.laneLabel)")
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 30, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss")
    }
    .padding(.leading, 14)
    .padding(.trailing, 6)
    .glassEffect(.regular.tint(ADEColor.success.opacity(0.08)).interactive(), in: Capsule())
    .shadow(color: .black.opacity(0.12), radius: 14, y: 6)
    .accessibilityElement(children: .contain)
    .onAppear {
      ADEHaptics.success()
      if !reduceMotion { arrived += 1 }
    }
  }
}
