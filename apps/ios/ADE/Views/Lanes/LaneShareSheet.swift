import SwiftUI
import UIKit

// The owner's Share sheet on the phone, settings-first like the computer's
// Share menu (`LaneSharePanel.tsx`): requests waiting on the owner first
// (polled every 5 s while open), then the access new people get (View,
// Feedback, Collaborate, with the main-checkout note), the lane's link (one
// tap to the system share sheet, Copy, one-time links, reset, off), a direct
// invite by email or GitHub collaborator, and the people with access, each
// with their own screen for every right. One NavigationStack of inset-grouped lists. `laneShareSheetHost()` shows it
// as an inspector: a pane on the right on iPad and the Duo's inner screen, a
// sheet from the bottom on a phone and the Duo's outer screen, switching by
// itself when the Duo folds. Every call goes to the lane's own machine
// (`LaneShareTarget.machine`).

// MARK: - Sheet

/// A URL handed to the system share sheet.
private struct LaneShareShareItem: Identifiable {
  let url: URL
  var id: String { url.absoluteString }
}

struct LaneShareSheet: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var model: LaneShareSheetModel
  @FocusState private var emailFocused: Bool
  /// The link waiting in the system share sheet (made on the first tap when there was none).
  @State private var shareItem: LaneShareShareItem?
  /// Copy turns into "Copied" for a moment.
  @State private var copied = false
  /// How the sheet closes when a host presents it (an inspector closes through its presenter).
  private let onClose: (() -> Void)?

  init(target: LaneShareTarget, model: LaneShareSheetModel? = nil, onClose: (() -> Void)? = nil) {
    _model = State(initialValue: model ?? LaneShareSheetModel(target: target, sync: SyncMenuSafePublisher.shared.service))
    self.onClose = onClose
  }

  var body: some View {
    NavigationStack {
      List {
        if let problem = model.problem {
          Section {
            ADESettingsNotice(
              message: problem.message,
              tone: problem.blocking ? .warn : .crit,
              actionTitle: "Try again",
              action: { Task { await model.load(sync: syncService) } }
            )
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
          }
        }
        // Requests first: they wait on the owner, and the half-height sheet shows them at once.
        requestsSection
        // What new people get, before the link and the invite that use it.
        accessSection
        linkSection
        inviteSection
        peopleSection
      }
      .adeSettingsList()
      .listSectionSpacing(14)
      .refreshable {
        await model.load(sync: syncService)
        await model.loadExtras(sync: syncService)
      }
      .navigationTitle("Share")
      .navigationBarTitleDisplayMode(.inline)
      .navigationSubtitleIfAvailable(model.target.laneName)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          // The system's × close button: compact in the sheet and in the side pane.
          Button(role: .close) { close() }
        }
      }
      .navigationDestination(for: LaneSharePersonRoute.self) { route in
        LaneSharePersonScreen(model: model, grantId: route.grantId)
      }
      .task {
        await model.load(sync: syncService)
        await model.loadExtras(sync: syncService)
        // Someone asking shows within seconds while the sheet stays open.
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(5))
          guard !Task.isCancelled else { return }
          await model.refreshRequests(sync: syncService)
        }
      }
    }
    // The focused computer or the open project changed under a sheet of the
    // focused computer's lane: close it rather than act on the new focus.
    .onChange(of: syncService.laneShareFocusScope) { _, _ in
      if !syncService.laneShareTargetIsCurrent(model.target) { close() }
    }
    .sheet(item: $shareItem) { item in
      WorkActivityViewController(items: [item.url])
        .presentationDetents([.medium, .large])
        .ignoresSafeArea()
    }
    .laneShareHighRiskAlert(model: model)
    .laneShareRevokeConfirmation($model.pendingRevoke, model: model, sync: syncService)
    .adeToast($model.toast)
  }

  private func close() {
    if let onClose { onClose() } else { dismiss() }
  }

  private var controlsDisabled: Bool {
    model.blocked || model.isBusy || (model.loading && model.list == nil)
  }

  /// Something opening in place; a plain fade with Reduce Motion.
  private var reveal: Animation {
    reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal
  }

  // MARK: Requests

  @ViewBuilder
  private var requestsSection: some View {
    if !model.requests.isEmpty || model.linksReadFailed {
      Section {
        if model.linksReadFailed {
          // The last read of requests or the link failed: what shows may be old.
          Button {
            Task { await model.load(sync: syncService) }
          } label: {
            Label("Couldn’t load requests. Tap to retry.", systemImage: "exclamationmark.triangle")
              .font(.subheadline)
              .foregroundStyle(ADEColor.warningText)
          }
          .buttonStyle(.plain)
          .disabled(model.isBusy)
          .adeSettingsListRow()
        }
        ForEach(model.requests) { request in
          LaneShareRequestRow(
            request: request,
            busy: model.busy == "request:\(request.id)",
            disabled: model.blocked || model.isBusy,
            isPrimaryLane: model.target.isPrimary,
            onApprove: { role in Task { await model.decide(request, approve: true, role: role, sync: syncService) } },
            onDeny: { Task { await model.decide(request, approve: false, role: nil, sync: syncService) } }
          )
          .adeSettingsListRow(insets: EdgeInsets(top: 11, leading: ADEKit.inset, bottom: 10, trailing: ADEKit.inset))
        }
      } header: {
        ADESettingsHeader(title: "Requests", inList: true, trailing: {
          LaneShareWaitingChip(count: model.requests.count)
        })
      }
    }
  }

  // MARK: Access for new people

  private var roleSelection: Binding<LaneShareRole?> {
    Binding(
      get: { model.newRole },
      set: { role in
        guard let role else { return }
        model.selectRole(role, sync: syncService)
      }
    )
  }

  @ViewBuilder
  private var accessSection: some View {
    Section {
      VStack(alignment: .leading, spacing: 8) {
        LaneShareRolePicker(selection: roleSelection, disabled: model.blocked)
        Text(model.newRole?.hint ?? "Custom access. Pick a role to reset.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .contentTransition(.opacity)
        if model.showsMainCheckoutWarning {
          LaneShareMainCheckoutWarning()
            .padding(.top, 2)
            .transition(.opacity.combined(with: .move(edge: .top)))
        }
      }
      .animation(reveal, value: model.showsMainCheckoutWarning)
      .animation(reveal, value: model.newRole)
      .adeSettingsListRow(insets: EdgeInsets(top: 10, leading: ADEKit.inset, bottom: 10, trailing: ADEKit.inset))

      if let settings = model.laneSettings {
        ADESettingsToggleRow(
          title: "Allow guests to wake",
          hint: "Up to \(settings.guestWakeMinutes) min/day of cloud compute.",
          isOn: Binding(
            get: { settings.guestWake },
            set: { on in Task { await model.setGuestWake(on, sync: syncService) } }
          ),
          disabled: model.blocked
        )
        .adeSettingsListRow()
      }
    } header: {
      ADESettingsHeader("Access for new people")
    }
  }

  // MARK: Link

  @ViewBuilder
  private var linkSection: some View {
    if model.linksSupported {
      let knock = model.links?.knock
      let role = (knock.flatMap { LaneShareRole(preset: $0.preset) } ?? model.newRole ?? .feedback)
      Section {
        VStack(alignment: .leading, spacing: 12) {
          HStack(alignment: .center, spacing: 12) {
            linkGlyph(on: knock != nil, role: role)
            VStack(alignment: .leading, spacing: 2) {
              Text("Ask-to-join link")
                .font(.system(size: 15.5, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              Text(knock == nil
                ? "People with the link request access first."
                : "Requests \(role.title) access. You approve each person.")
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .contentTransition(.opacity)
            }
            Spacer(minLength: 4)
            linkMenu(knock: knock)
          }
          .accessibilityElement(children: .contain)
          HStack(spacing: 8) {
            shareButton(knock: knock)
            copyButton
          }
        }
        .animation(reveal, value: role)
        .animation(reveal, value: knock == nil)
        .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
      } header: {
        ADESettingsHeader("Share link")
      } footer: {
        if let count = model.links?.once.count, count > 0 {
          Text("\(count) active one-time link\(count == 1 ? "" : "s"). Valid for 24 hours.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
    }
  }

  /// The link's glyph in a soft halo of the role's hue; muted until there is a link.
  private func linkGlyph(on: Bool, role: LaneShareRole) -> some View {
    let tint = on ? (role == .view ? ADEColor.accent : role.tint) : ADEColor.textMuted
    return Image(systemName: on ? "link" : "link.badge.plus")
      .font(.system(size: 15, weight: .semibold))
      .foregroundStyle(tint)
      .contentTransition(.symbolEffect(.replace))
      .frame(width: 40, height: 40)
      .background(Circle().fill(tint.opacity(0.13)))
      .background(Circle().fill(tint.opacity(0.06)).padding(-5))
      .padding(5)
      .accessibilityHidden(true)
  }

  /// One tap to the system share sheet: straight from the link, or after making it.
  @ViewBuilder
  private func shareButton(knock: LaneShareLink?) -> some View {
    let label = HStack(spacing: 7) {
      if model.busy == "link" {
        ProgressView().controlSize(.small).tint(.white)
      } else {
        Image(systemName: "square.and.arrow.up")
          .font(.system(size: 14, weight: .semibold))
      }
      Text("Share link")
    }
    if let url = knock?.url.flatMap(URL.init(string:)) {
      ShareLink(item: url, subject: Text(model.target.laneName), message: Text("Join my lane \(model.target.laneName) in \(Brand.name)")) {
        label
      }
      .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      .disabled(model.blocked)
    } else {
      Button {
        Task {
          guard let url = await model.knockLinkURL(sync: syncService) else { return }
          ADEHaptics.light()
          shareItem = LaneShareShareItem(url: url)
        }
      } label: { label }
      .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      .disabled(model.blocked || model.isBusy)
    }
  }

  /// Copy, which turns into an emerald "Copied" with its glyph morphing to a check.
  private var copyButton: some View {
    Button {
      Task {
        guard await model.copyLink(sync: syncService) else { return }
        withAnimation(LaneShareMotion.select) { copied = true }
        try? await Task.sleep(for: .seconds(1.6))
        withAnimation(LaneShareMotion.select) { copied = false }
      }
    } label: {
      HStack(spacing: 6) {
        Image(systemName: copied ? "checkmark" : "doc.on.doc")
          .font(.system(size: 13, weight: .semibold))
          .contentTransition(.symbolEffect(.replace))
        Text(copied ? "Copied" : "Copy")
          .contentTransition(.interpolate)
      }
      .padding(.horizontal, 6)
      .frame(minHeight: 46)
    }
    .buttonStyle(LaneShareTactileButtonStyle(tone: copied ? .ok : .neutral))
    .fixedSize()
    .disabled(model.blocked || model.isBusy)
    .accessibilityLabel(copied ? "Link copied" : "Copy link")
  }

  private func linkMenu(knock: LaneShareLink?) -> some View {
    ADEMenu {
      Button {
        Task { await model.copyOnceLink(sync: syncService) }
      } label: {
        Label("One-time link (\((model.newRole ?? .feedback).title))", systemImage: "1.circle")
      }
      if knock != nil {
        Divider()
        Button {
          Task { await model.resetLink(sync: syncService) }
        } label: {
          Label("Reset link", systemImage: "arrow.clockwise")
        }
        Button(role: .destructive) {
          Task { await model.turnOffLink(sync: syncService) }
        } label: {
          Label("Turn off link", systemImage: "xmark.circle")
        }
      }
    } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 32, height: 32)
        .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("More link options")
    .disabled(model.blocked || model.isBusy)
  }

  // MARK: Invite

  @ViewBuilder
  private var inviteSection: some View {
    let typing = !model.email.trimmingCharacters(in: .whitespaces).isEmpty
    let valid = model.receiver != nil
    let suggestions = model.suggestions
    Section {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 8) {
          HStack(spacing: 8) {
            Image(systemName: model.email.hasPrefix("@") ? "at" : "envelope")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(emailFocused ? ADEColor.accent : ADEColor.textMuted)
              .contentTransition(.symbolEffect(.replace))
              .accessibilityHidden(true)
            TextField(
              model.atLimit ? "Guest limit reached (\(laneShareMaxGuests) max)" : "Email or @github",
              text: $model.email
            )
            .font(.system(size: 15))
            .keyboardType(.emailAddress)
            .textContentType(.emailAddress)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.send)
            .focused($emailFocused)
            .streamerFieldMask(streamerMode && typing && (!model.email.hasPrefix("@") || StreamerMode.hidesAddress(model.email)))
            .onSubmit { model.invite(sync: syncService) }
            .disabled(controlsDisabled || model.atLimit)
            .accessibilityLabel("Email address or GitHub collaborator to invite")
          }
          .padding(.horizontal, 14)
          .frame(minHeight: 44)
          .background(Capsule(style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
          .overlay(
            Capsule(style: .continuous)
              .strokeBorder(emailFocused ? ADEColor.accent.opacity(0.55) : ADEKit.edge, lineWidth: emailFocused ? 1 : 0.75)
          )
          Button {
            emailFocused = false
            model.invite(sync: syncService)
          } label: {
            Group {
              if model.busy == "invite" {
                ProgressView().controlSize(.small).tint(valid ? .white : ADEColor.textSecondary)
              } else {
                Text("Invite")
              }
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 44)
          }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: valid))
          .fixedSize()
          .disabled(!typing || controlsDisabled || model.atLimit)
        }
        .animation(LaneShareMotion.select, value: valid)
        .animation(.easeOut(duration: 0.15), value: emailFocused)

        if !suggestions.isEmpty {
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
              ForEach(suggestions) { collaborator in
                suggestionChip(collaborator)
                  .transition(.scale(scale: 0.88).combined(with: .opacity))
              }
            }
            .padding(.vertical, 1)
          }
          .scrollClipDisabled()
          .transition(.opacity.combined(with: .move(edge: .top)))
        }
      }
      .animation(reveal, value: suggestions.map(\.login))
      .adeSettingsListRow(insets: EdgeInsets(top: 10, leading: ADEKit.inset, bottom: 10, trailing: ADEKit.inset))

      if typing && model.newRights.forHost(model.cliTyping).risk.level != .low {
        LaneShareRiskLine(rights: model.newRights.forHost(model.cliTyping))
          .adeSettingsListRow()
      }
      if typing || model.newRole == nil {
        LaneShareMoreOptionsLink(rights: $model.newRights, cliTyping: model.cliTyping, disabled: controlsDisabled)
          .adeSettingsListRow()
      }

      if let formError = model.formError, !model.blocked {
        Label(formError, systemImage: "exclamationmark.triangle.fill")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.warningText)
          .fixedSize(horizontal: false, vertical: true)
          .adeSettingsListRow()
      }
    } header: {
      ADESettingsHeader("Invite directly")
    }
  }

  /// A repository collaborator to pick: avatar and login in a quiet capsule.
  private func suggestionChip(_ collaborator: LaneShareCollaborator) -> some View {
    Button {
      LaneShareMotion.selectionHaptic()
      model.pickCollaborator(collaborator)
    } label: {
      HStack(spacing: 7) {
        LaneShareCollaboratorAvatar(collaborator: collaborator, size: 24)
        Text("@\(collaborator.login)")
          .font(.system(size: 13.5, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
      }
      .padding(.leading, 4)
      .padding(.trailing, 12)
      .frame(minHeight: 34)
      .background(Capsule(style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
      .overlay(Capsule(style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
      .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Invite GitHub collaborator \(collaborator.login)")
  }

  // MARK: People

  @ViewBuilder
  private var peopleSection: some View {
    if model.list == nil && model.problem == nil {
      Section {
        HStack(spacing: 10) {
          ProgressView().controlSize(.small)
          Text("Loading people…")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .adeSettingsListRow()
      }
    } else if !model.shares.isEmpty {
      Section {
        ForEach(model.shares) { entry in
          NavigationLink(value: LaneSharePersonRoute(grantId: entry.grantId)) {
            LaneSharePersonRow(
              entry: entry,
              access: model.edits[entry.grantId] == nil ? entry.accessTitle : model.shownRights(entry).accessTitle,
              revokePending: model.isRevokePending(entry)
            )
          }
          .adeSettingsListRow()
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if entry.isLive && entry.local {
              Button(role: .destructive) {
                model.pendingRevoke = entry
              } label: {
                Label(model.isRevokePending(entry) ? "Remove again" : "Remove", systemImage: "person.crop.circle.badge.xmark")
              }
            }
          }
        }
      } header: {
        ADESettingsHeader("People", hint: "\(model.liveCount) of \(laneShareMaxGuests)")
      }
    }
  }
}

/// A collaborator's GitHub avatar, else their monogram.
struct LaneShareCollaboratorAvatar: View {
  let collaborator: LaneShareCollaborator
  var size: CGFloat = 26

  private var imageURL: URL? {
    collaborator.avatarUrl.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
  }

  var body: some View {
    ADEAvatarImage(url: imageURL) {
      LaneShareMonogramView(name: "@\(collaborator.login)", seed: collaborator.login.lowercased(), size: size)
    }
    .frame(width: size, height: size)
    .clipShape(Circle())
    .accessibilityHidden(true)
  }
}

// MARK: - Confirmations

private extension View {
  func laneShareHighRiskAlert(model: LaneShareSheetModel) -> some View {
    alert(
      "Confirm high-risk access",
      isPresented: Binding(
        get: { model.pendingHighRisk != nil },
        set: { if !$0 { model.pendingHighRisk = nil } }
      ),
      presenting: model.pendingHighRisk
    ) { pending in
      if !StreamerMode.hidesAddress(pending.who) {
        Button("Trust \(pending.who) and share", role: .destructive) {
          model.pendingHighRisk = nil
          pending.run()
        }
      }
      Button("Cancel", role: .cancel) { model.pendingHighRisk = nil }
    } message: { pending in
      if StreamerMode.hidesAddress(pending.who) {
        Text("Stop sharing your screen and turn off Streamer mode to verify the email address before granting this access.")
      } else {
        Text("This access lets \(pending.who) act on your computer:\n\n" + pending.reasons.map { "• \($0)" }.joined(separator: "\n"))
      }
    }
  }
}

extension View {
  /// "Stop sharing with …?" for the share in `pending`.
  func laneShareRevokeConfirmation(
    _ pending: Binding<LaneShareGivenEntry?>,
    model: LaneShareSheetModel,
    sync: SyncService,
    onRevoked: (() -> Void)? = nil
  ) -> some View {
    alert(
      "Stop sharing with \(StreamerMode.participant(pending.wrappedValue?.guestLabel(fallback: "this guest") ?? "this guest"))?",
      isPresented: Binding(
        get: { pending.wrappedValue != nil },
        set: { if !$0 { pending.wrappedValue = nil } }
      ),
      presenting: pending.wrappedValue
    ) { entry in
      Button("Stop sharing", role: .destructive) {
        pending.wrappedValue = nil
        Task {
          if await model.revoke(entry, sync: sync) { onRevoked?() }
        }
      }
      Button("Cancel", role: .cancel) { pending.wrappedValue = nil }
    } message: { _ in
      Text("They lose access right away. Running turns will finish.")
    }
  }

  /// The share sheet's machine line under its title, where the system has one.
  @ViewBuilder
  func navigationSubtitleIfAvailable(_ text: String) -> some View {
    if #available(iOS 26.0, *) {
      navigationSubtitle(text)
    } else {
      self
    }
  }
}

// MARK: - Chat header mark

/// What a chat's header shows about its lane's sharing: nil while the lane is
/// not shared (or the phone has not read its machine's list yet).
struct LaneShareHeaderState: Equatable {
  let target: LaneShareTarget
  let people: Int
  /// A guest is connected now.
  let present: Bool
}

extension SyncService {
  /// The header state of a chat's lane, from the last list its machine gave.
  func laneShareHeaderState(for lane: LaneShareChatLane) -> LaneShareHeaderState? {
    laneShareHeaderState(laneId: lane.laneId, laneName: lane.name, isPrimary: lane.isPrimary)
  }

  func laneShareHeaderState(laneId: String, laneName: String, isPrimary: Bool? = nil) -> LaneShareHeaderState? {
    let resolvedPrimary = isPrimary ?? laneShareLaneIsPrimary(laneId: laneId, laneName: laneName, loaded: nil)
    guard let target = laneShareTarget(laneId: laneId, laneName: laneName, isPrimary: resolvedPrimary) else { return nil }
    let live = LaneShareStatusStore.shared.shares(laneId: target.laneId, on: target.machine, sync: self).filter(\.isLive)
    guard !live.isEmpty else { return nil }
    return LaneShareHeaderState(target: target, people: live.count, present: live.contains(where: \.isHereNow))
  }
}

/// A small share icon in a chat's header when the chat's lane is shared,
/// filled while a guest is here now. Opens the lane's share sheet. The
/// parent shows it only with a state, so a bar never gets an empty item.
struct LaneShareHeaderButton: View {
  let state: LaneShareHeaderState
  var inToolbar = false

  var body: some View {
    if inToolbar {
      button
        .foregroundStyle(state.present ? ADEColor.success : ADEColor.textPrimary)
    } else {
      button
        .buttonStyle(.plain)
    }
  }

  private var button: some View {
    Button {
      ADEHaptics.light()
      LaneSharePresenter.shared.present(state.target)
    } label: {
      if inToolbar {
        Label("Sharing", systemImage: state.present ? "person.2.fill" : "person.2")
      } else {
        WorkChatGlassCircleLabel(
          systemName: state.present ? "person.2.fill" : "person.2",
          glyphSize: 16,
          tint: state.present ? ADEColor.success : ADEColor.textSecondary
        )
      }
    }
    .accessibilityLabel(state.present
      ? "Shared lane, a guest is here now"
      : "Shared lane, \(state.people == 1 ? "1 person has" : "\(state.people) people have") access")
    .accessibilityHint("Opens who has access")
  }
}

extension View {
  /// Reads the lane machine's share list when a chat of the lane opens, or its
  /// computer connects under it, at most once a minute per machine
  /// (`LaneShareStatusStore.staleAfter`).
  func laneShareStatusRefresh(laneId: String?, sync: SyncService) -> some View {
    task(id: "\(laneId ?? "")|\(sync.activeProjectId ?? "")|\(sync.canAskForLiveRequests())") {
      guard let laneId, !laneId.isEmpty,
            let target = sync.laneShareTarget(laneId: laneId, laneName: "", isPrimary: false) else { return }
      LaneShareStatusStore.shared.refreshIfStale(target.machine, sync: sync)
    }
  }
}
