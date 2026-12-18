import SwiftUI

// The guest's side of a share link or invite on the phone, and the app-root
// host that presents every guest surface (`laneShareGuestHost()`):
//
// - `LaneShareLinkSheet`: a knock link (ask to join, with a note; the sheet
//   turns into "Request sent" in place and opens the lane if the owner lets
//   them in while it shows), a one-time link (Join lane), or a direct invite
//   (Decline / Accept & Open). An owner opening their own link goes to the lane.
// - `LaneShareGuestScreen` as a full-screen cover for the open shared lane.
// - A quiet banner when one of this person's requests was approved, with Open.
//
// Mirrors `LaneShareLinkLanding.tsx` and `LaneShareGuestShelf.tsx`. Every
// call goes to the account directory (`LaneShareGuestStore`), never to a
// paired computer.

// MARK: - Presentation

/// What the guest sheet shows.
enum LaneShareGuestSheetItem: Identifiable, Equatable {
  /// A knock (`lk_…`) or one-time (`lo_…`) link token.
  case link(String)
  /// A pending invite's grant id.
  case invite(String)
  /// A fixture visit (previews): no directory call.
  case preview(LaneShareLinkVisit)

  var id: String {
    switch self {
    case .link(let token): return "link:\(token)"
    case .invite(let grantId): return "invite:\(grantId)"
    case .preview: return "preview"
    }
  }
}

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
  /// Gone without its own `onDismiss` (closed with a sheet it sat on): no
  /// longer counted, so nothing waits on it forever.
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

  /// The account and the app coming to the front: each change reads the directory again.
  private var refreshKey: String {
    "\(accountService.isSignedIn)|\(accountService.identity?.userId ?? "")|\(scenePhase == .active)"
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
      ), onDismiss: { presenter.rootSheetDismissed(LaneShareGuestPresenter.guestLaneSheet) }) { cover in
        LaneShareGuestScreen(grantId: cover.id)
          .laneShareRootSheet(LaneShareGuestPresenter.guestLaneSheet)
      }
      .overlay(alignment: .top) {
        approvalBanner
          .animation(reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.86), value: store.approvedBanner)
      }
      .task(id: refreshKey) {
        store.syncAccountBoundary()
        guard accountService.isSignedIn else {
          presenter.dismissAll()
          return
        }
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
      Text("\(banner.giverLabel) let you into \(banner.laneLabel)")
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

// MARK: - Link and invite sheet

/// The guest's invitation pass. One elevated card carries the owner, the lane
/// and the role in its hue, under a whisper of that hue washing down from the
/// top of the sheet. Request access springs into "Request sent" in place.
struct LaneShareLinkSheet: View {
  let item: LaneShareGuestSheetItem
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorScheme) private var colorScheme
  @State private var phase: Phase = .loading
  @State private var note = ""
  @State private var busy = false
  @State private var errorText: String?
  /// Bumped when "Request sent" lands, to bounce its check.
  @State private var sentBounce = 0
  /// The sent emblem's halo, grown in once.
  @State private var sentHalo = false
  @FocusState private var noteFocused: Bool

  private var store: LaneShareGuestStore { .shared }
  private var presenter: LaneShareGuestPresenter { .shared }
  private var syncService: SyncService { syncPublishes.service }

  fileprivate enum Phase: Equatable {
    case loading
    case failed(LaneShareGuestProblem)
    /// This account's own link: off to the lane.
    case owner(LaneShareLinkVisit)
    /// Used, expired or turned off.
    case closed(LaneShareLinkVisit)
    /// A knock link: ask, with a note.
    case ask(LaneShareLinkVisit)
    /// A one-time link: join now.
    case join(LaneShareLinkVisit)
    /// This account already has the lane.
    case already(LaneShareLinkVisit, grantId: String)
    /// The ask went out; waiting on the owner.
    case sent(owner: String, lane: String, request: LaneShareOutgoingRequest)
    /// A direct invite waiting for an answer.
    case invite(LaneShareReceivedEntry)
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        content
          .frame(maxWidth: 520)
          .frame(maxWidth: .infinity)
          .padding(.horizontal, 20)
          .padding(.top, 4)
          .padding(.bottom, 28)
          .animation(reduceMotion ? .easeInOut(duration: 0.2) : LaneShareMotion.morph, value: phase)
      }
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .background { backdrop }
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { close() }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .task(id: item.id) { await load() }
  }

  /// The page, with the role's hue washing down from the top (6 to 10%).
  private var backdrop: some View {
    let dark = colorScheme == .dark
    return ZStack(alignment: .top) {
      ADEColor.pageBackground
      RadialGradient(
        colors: [glow.opacity(dark ? 0.10 : 0.07), glow.opacity(0)],
        center: .top,
        startRadius: 0,
        endRadius: 380
      )
      .frame(height: 420)
      .scaleEffect(x: 1.6, y: 1, anchor: .top)
      .animation(reduceMotion ? nil : LaneShareMotion.morph, value: phase)
    }
    .ignoresSafeArea()
    .accessibilityHidden(true)
  }

  /// The hue of the glow: the role on offer, emerald once the request is out.
  private var glow: Color {
    switch phase {
    case .ask(let visit), .join(let visit), .already(let visit, _):
      return passTint(visit.role)
    case .invite(let entry):
      return passTint(entry.role)
    case .sent:
      return ADEColor.success
    case .owner:
      return ADEColor.accent
    case .failed, .closed:
      return ADEColor.warning
    case .loading:
      return ADEColor.textSecondary
    }
  }

  /// A role's hue for the pass; View reads cool and neutral.
  private func passTint(_ role: LaneShareRole?) -> Color {
    guard let role else { return ADEColor.textSecondary }
    return role == .view ? ADEColor.info : role.tint
  }

  private func close() {
    presenter.dismissLink()
    presenter.dismissInvite()
    dismiss()
  }

  // MARK: Loading

  private func load() async {
    errorText = nil
    switch item {
    case .preview(let visit):
      phase = resolvedPhase(for: visit)
    case .link(let token):
      do {
        let visit = try await store.visitLink(token: token)
        phase = resolvedPhase(for: visit)
      } catch {
        phase = .failed(laneShareGuestProblemFromError(error))
      }
    case .invite(let grantId):
      var entry = store.received.first { $0.grantId == grantId }
      if entry == nil {
        await store.refreshReceived()
        entry = store.received.first { $0.grantId == grantId }
      }
      guard let entry else {
        // Not in this account's list (yet): the lane screen asks the directory itself.
        enter(grantId)
        return
      }
      if entry.isActive {
        enter(grantId)
      } else if entry.isPending && !entry.inviteExpired() {
        phase = .invite(entry)
      } else {
        phase = .failed(LaneShareGuestProblem(code: "share_closed", message: entry.inviteExpired()
          ? "This invite expired. Ask \(firstName(entry.ownerDisplayName)) for a new one."
          : "This share has ended."))
      }
    }
  }

  private func resolvedPhase(for visit: LaneShareLinkVisit) -> Phase {
    if visit.isOwner { return .owner(visit) }
    if let grantId = visit.grantId { return .already(visit, grantId: grantId) }
    if let request = visit.request, request.isPending {
      return .sent(owner: owner(visit), lane: lane(visit), request: request)
    }
    guard visit.state == "open" else { return .closed(visit) }
    return visit.kind == "once" ? .join(visit) : .ask(visit)
  }

  private func owner(_ visit: LaneShareLinkVisit) -> String {
    visit.giverLabel?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "The owner"
  }

  private func firstName(_ owner: String) -> String {
    let trimmed = owner.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed == "The owner" || trimmed.isEmpty { return trimmed }
    return trimmed.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? trimmed
  }

  private func roleDescription(_ role: LaneShareRole?, owner: String) -> String {
    guard let role else { return "Custom access set by \(firstName(owner))." }
    switch role {
    case .view: return "Watch chats and terminals. Read-only."
    case .feedback: return "Comment and draft messages for \(firstName(owner))."
    case .collaborate: return "Run agent turns and start chats."
    }
  }

  private func lane(_ visit: LaneShareLinkVisit) -> String {
    visit.laneLabel?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "Shared lane"
  }

  /// Closes this sheet, then opens the lane.
  private func enter(_ grantId: String) {
    laneShareEnterGuestLaneClosingSettings(grantId, sync: syncService)
  }

  // MARK: Content

  @ViewBuilder
  private var content: some View {
    switch phase {
    case .loading:
      VStack(spacing: 14) {
        ProgressView()
          .controlSize(.regular)
        Text("Opening link…")
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .frame(maxWidth: .infinity, minHeight: 240)
      .transition(.opacity)
    case .failed(let problem):
      statusCard(symbol: "exclamationmark.triangle.fill", tint: ADEColor.warning, title: "Can't open link", message: problem.message) {
        Button("Close") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(wide: true))
      }
    case .owner(let visit):
      ownerContent(visit)
    case .closed(let visit):
      statusCard(symbol: "link.badge.plus", tint: ADEColor.textMuted, title: closedTitle(visit), message: "Ask \(firstName(owner(visit))) for a new link.") {
        Button("Close") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(wide: true))
      }
    case .ask(let visit):
      askContent(visit)
    case .join(let visit):
      VStack(spacing: 18) {
        passCard(owner: owner(visit), lane: lane(visit), project: visit.projectLabel, role: visit.role)
        errorLine
        Button {
          Task { await join(visit) }
        } label: {
          busyLabel("Join lane", symbol: "arrow.right.circle.fill")
        }
        .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
        .disabled(busy)
        Text("One-time link for the first person who opens it.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
      }
      .transition(passTransition)
    case .already(let visit, let grantId):
      VStack(spacing: 18) {
        passCard(owner: owner(visit), lane: lane(visit), project: visit.projectLabel, role: visit.role)
        Label("You already have access", systemImage: "checkmark.circle.fill")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.successText)
        Button {
          enter(grantId)
        } label: {
          Text("Open lane")
        }
        .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      }
      .transition(passTransition)
    case .sent(let owner, let lane, let request):
      sentContent(owner: owner, lane: lane, request: request)
    case .invite(let entry):
      inviteContent(entry)
    }
  }

  private var passTransition: AnyTransition {
    .asymmetric(
      insertion: .opacity.combined(with: .scale(scale: 0.97, anchor: .top)),
      removal: .opacity.combined(with: .scale(scale: 0.98))
    )
  }

  private func closedTitle(_ visit: LaneShareLinkVisit) -> String {
    switch visit.state {
    case "used": return "Link already used"
    case "revoked": return "Link turned off"
    default: return "Link expired"
    }
  }

  /// The pass: the owner's monogram in a ring of the role's hue, the lane as
  /// the title, whose and where in plain words, the role as a tinted pill and
  /// what it lets you do.
  private func passCard(owner: String, lane: String, project: String?, role: LaneShareRole?, fallbackTitle: String = "Custom access") -> some View {
    let tint = passTint(role)
    let dark = colorScheme == .dark
    let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
    return VStack(spacing: 14) {
      LaneShareMonogramView(name: owner, seed: owner.lowercased(), size: 48, ringed: true)
        .padding(3)
        .background(Circle().fill(ADEColor.cardBackground))
        .overlay(Circle().strokeBorder(tint.opacity(0.38), lineWidth: 1))
        .shadow(color: tint.opacity(dark ? 0.30 : 0.16), radius: 10, y: 3)
      VStack(spacing: 4) {
        Text(lane)
          .font(.system(size: 20, weight: .semibold))
          .tracking(-0.4)
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
          .lineLimit(2)
        Text(passSubtitle(owner: owner, project: project))
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .lineLimit(2)
      }
      VStack(spacing: 9) {
        HStack(spacing: 6) {
          Image(systemName: role?.symbol ?? "slider.horizontal.3")
            .font(.system(size: 11.5, weight: .semibold))
          Text(role?.title ?? fallbackTitle)
        }
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(role == .view ? ADEColor.workingText : (role?.ink ?? ADEColor.textSecondary))
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Capsule().fill(tint.opacity(dark ? 0.18 : 0.12)))
        Text(roleDescription(role, owner: owner))
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.horizontal, 20)
    .padding(.top, 24)
    .padding(.bottom, 20)
    .frame(maxWidth: .infinity)
    .background(shape.fill(ADEColor.cardBackground))
    .overlay(ADEKitRim(shape: shape, tint: role == nil ? nil : tint))
    .shadow(color: .black.opacity(dark ? 0.36 : 0.06), radius: 20, y: 10)
    .accessibilityElement(children: .combine)
  }

  /// "Harris Lee in finance-app", or "Shared by Harris Lee".
  private func passSubtitle(owner: String, project: String?) -> String {
    guard let project = project?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty else { return "Shared by \(owner)" }
    return "\(owner) in \(project)"
  }

  @ViewBuilder
  private var errorLine: some View {
    if let errorText {
      Label(errorText, systemImage: "exclamationmark.triangle.fill")
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.warningText)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .transition(.opacity.combined(with: .move(edge: .top)))
    }
  }

  private func busyLabel(_ title: String, symbol: String? = nil) -> some View {
    HStack(spacing: 8) {
      if busy {
        ProgressView().controlSize(.small).tint(.white)
      } else if let symbol {
        Image(systemName: symbol)
          .font(.system(size: 14, weight: .semibold))
      }
      Text(title)
    }
  }

  private func askContent(_ visit: LaneShareLinkVisit) -> some View {
    let ownerName = owner(visit)
    return VStack(spacing: 18) {
      passCard(owner: ownerName, lane: lane(visit), project: visit.projectLabel, role: visit.role)
      VStack(alignment: .leading, spacing: 7) {
        TextField("Add a note (optional)", text: $note, axis: .vertical)
          .lineLimit(2...4)
          .font(.system(size: 15))
          .focused($noteFocused)
          .padding(.horizontal, 14)
          .padding(.vertical, 12)
          .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
          .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
              .strokeBorder(noteFocused ? ADEColor.accent.opacity(0.5) : ADEKit.edge, lineWidth: noteFocused ? 1 : 0.75)
          )
          .animation(.easeOut(duration: 0.15), value: noteFocused)
          .onChange(of: note) { _, next in
            if next.count > 500 { note = String(next.prefix(500)) }
          }
        if let email = AccountService.shared.identity?.email?.nonEmpty {
          Text("Asking as \(email)")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.leading, 4)
        }
      }
      errorLine
      Button {
        noteFocused = false
        Task { await requestAccess(visit) }
      } label: {
        busyLabel("Request access", symbol: "paperplane.fill")
      }
      .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      .disabled(busy)
    }
    .transition(passTransition)
  }

  /// "Request sent": an emerald check that bounces in inside a growing halo,
  /// what happens next, and Withdraw beside Done.
  private func sentContent(owner: String, lane: String, request: LaneShareOutgoingRequest) -> some View {
    VStack(alignment: .center, spacing: 16) {
      ZStack {
        Circle()
          .fill(ADEColor.success.opacity(0.08))
          .frame(width: 104, height: 104)
          .scaleEffect(sentHalo ? 1 : 0.55)
          .opacity(sentHalo ? 1 : 0)
        Circle()
          .fill(ADEColor.success.opacity(0.15))
          .frame(width: 68, height: 68)
        Image(systemName: "checkmark")
          .font(.system(size: 27, weight: .bold))
          .foregroundStyle(ADEColor.success)
          .symbolEffect(.bounce, value: sentBounce)
      }
      .padding(.top, 10)
      .accessibilityHidden(true)
      VStack(spacing: 6) {
        Text("Request sent to \(firstName(owner))")
          .font(.system(size: 20, weight: .semibold))
          .tracking(-0.4)
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        Text("We'll notify you when approved. Manage anytime in Settings › Sharing.")
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 6)
      }
      Label(lane, systemImage: "square.stack.3d.up")
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 11)
        .padding(.vertical, 5)
        .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
      errorLine
      HStack(spacing: 10) {
        Button {
          Task { await withdraw(request) }
        } label: {
          busyLabel("Withdraw")
        }
        .buttonStyle(LaneShareTactileButtonStyle(wide: true))
        .disabled(busy)
        Button("Done") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      }
      .padding(.top, 6)
    }
    .frame(maxWidth: .infinity)
    .transition(.asymmetric(
      insertion: .opacity.combined(with: .scale(scale: 0.92)),
      removal: .opacity
    ))
    .onAppear {
      guard !reduceMotion else {
        sentHalo = true
        return
      }
      withAnimation(LaneShareMotion.morph.delay(0.12)) { sentHalo = true }
      sentBounce += 1
    }
    .onDisappear { sentHalo = false }
    // Opens the lane if they let this person in while the sheet shows.
    .task(id: request.id) { await watchApproval(of: request) }
  }

  private func inviteContent(_ entry: LaneShareReceivedEntry) -> some View {
    VStack(spacing: 18) {
      passCard(owner: entry.ownerDisplayName, lane: entry.laneDisplayName, project: entry.projectLabel, role: entry.role, fallbackTitle: entry.accessTitle)
      if let expires = entry.inviteExpiresAt {
        Label(
          "Expires \(Date(timeIntervalSince1970: expires / 1000).formatted(.dateTime.weekday(.abbreviated).hour().minute()))",
          systemImage: "clock"
        )
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
      }
      errorLine
      HStack(spacing: 10) {
        Button {
          Task { await decline(entry) }
        } label: {
          Text("Decline")
        }
        .buttonStyle(LaneShareTactileButtonStyle(wide: true))
        Button {
          Task { await accept(entry) }
        } label: {
          busyLabel("Accept & open")
        }
        .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      }
      .disabled(busy)
    }
    .transition(passTransition)
  }

  private func ownerContent(_ visit: LaneShareLinkVisit) -> some View {
    let machine = syncService.laneShareLiveMachine(accountMachineKey: visit.ownerMachineKey)
    let laneId = visit.ownerLaneId
    return statusCard(
      symbol: "person.crop.circle.badge.checkmark",
      tint: ADEColor.accent,
      title: machine != nil && laneId != nil ? "Opening your lane…" : "This is your link",
      message: machine != nil && laneId != nil
        ? lane(visit)
        : "Open \(lane(visit)) on its computer, or manage access in Settings › Sharing."
    ) {
      Button {
        // Settings opens once this sheet has gone (from its `onDismiss`).
        let sync = syncService
        presenter.afterClosingRootSheets(sync: sync) { sync.presentSettings(.sharing) }
      } label: {
        Text("Open Sharing settings")
      }
      .buttonStyle(LaneShareTactileButtonStyle(wide: true))
    }
    .task(id: visit.ownerLaneId ?? "") {
      guard let machine, let laneId else { return }
      // Off to the lane once this sheet has gone (from its `onDismiss`).
      let sync = syncService
      let request = LaneNavigationRequest(laneId: machine.navigationLaneId(laneId), projectName: visit.projectLabel)
      presenter.afterClosingRootSheets(sync: sync) { sync.requestedLaneNavigation = request }
    }
  }

  private func statusCard<Actions: View>(
    symbol: String,
    tint: Color,
    title: String,
    message: String,
    @ViewBuilder actions: () -> Actions
  ) -> some View {
    VStack(spacing: 14) {
      Image(systemName: symbol)
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 58, height: 58)
        .background(Circle().fill(tint.opacity(0.12)))
        .background(Circle().fill(tint.opacity(0.05)).padding(-8))
        .padding(.bottom, 2)
        .accessibilityHidden(true)
      VStack(spacing: 6) {
        Text(title)
          .font(.system(size: 19, weight: .semibold))
          .tracking(-0.3)
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        Text(message)
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
      actions()
        .padding(.top, 8)
    }
    .frame(maxWidth: .infinity)
    .padding(.top, 20)
    .transition(.opacity.combined(with: .scale(scale: 0.97)))
  }

  // MARK: Actions

  private var linkToken: String? {
    if case .link(let token) = item { return token }
    return nil
  }

  private func requestAccess(_ visit: LaneShareLinkVisit) async {
    guard let token = linkToken, !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
      switch try await store.joinLink(token: token, note: trimmed.isEmpty ? nil : trimmed) {
      case .requested(let request):
        ADEHaptics.success()
        phase = .sent(owner: owner(visit), lane: lane(visit), request: request)
      case .joined(let entry):
        ADEHaptics.success()
        enter(entry.grantId)
      case .alreadyShared(let grantId):
        enter(grantId)
      }
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func join(_ visit: LaneShareLinkVisit) async {
    guard let token = linkToken, !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      switch try await store.joinLink(token: token) {
      case .joined(let entry):
        ADEHaptics.success()
        enter(entry.grantId)
      case .alreadyShared(let grantId):
        enter(grantId)
      case .requested(let request):
        phase = .sent(owner: owner(visit), lane: lane(visit), request: request)
      }
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func withdraw(_ request: LaneShareOutgoingRequest) async {
    guard !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      try await store.withdrawRequest(requestId: request.id)
      ADEHaptics.success()
      close()
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func accept(_ entry: LaneShareReceivedEntry) async {
    guard !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      try await store.acceptInvite(grantId: entry.grantId)
      ADEHaptics.success()
      enter(entry.grantId)
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func decline(_ entry: LaneShareReceivedEntry) async {
    guard !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      try await store.leaveShare(grantId: entry.grantId)
      ADEHaptics.success()
      close()
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  /// Reads the directory every few seconds while "Request sent" shows; opens
  /// the lane once it is approved, and says so if they said no.
  private func watchApproval(of request: LaneShareOutgoingRequest) async {
    if case .preview = item { return }
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(5))
      guard !Task.isCancelled else { return }
      await store.refreshAll(force: true)
      if let banner = store.approvedBanner, banner.requestId == request.id {
        store.dismissApprovedBanner()
        enter(banner.grantId)
        return
      }
      guard let current = store.outgoingRequests.first(where: { $0.id == request.id }) else { continue }
      switch current.state {
      case "approved":
        if let grantId = current.resultGrantId {
          store.dismissApprovedBanner()
          enter(grantId)
          return
        }
      case "denied":
        phase = .failed(LaneShareGuestProblem(code: "denied", message: "\(firstName(current.ownerDisplayName)) declined for now. You can ask again tomorrow."))
        return
      case "expired", "withdrawn":
        phase = .failed(LaneShareGuestProblem(code: current.state, message: "This request is no longer active."))
        return
      default:
        continue
      }
    }
  }
}

private extension String {
  /// Nil when empty.
  var nonEmpty: String? { isEmpty ? nil : self }
}
