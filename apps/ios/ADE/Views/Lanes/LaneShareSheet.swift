import SwiftUI
import UIKit

// The owner's Share sheet on the phone, the computer's Share menu
// (`LaneSharePanel.tsx`) in content: add people by email with a role (View,
// Feedback, Collaborate) and its risk; people asking to join, for more access
// or to wake the computer, answered here; the people with access (here now,
// last seen, an invite's time left) with their own screen for every right;
// and the lane's link (anyone signed in can ask; one-time links; reset; off).
// One NavigationStack of inset-grouped lists. `laneShareSheetHost()` shows it
// as an inspector: a pane on the right on iPad and the Duo's inner screen, a
// sheet from the bottom on a phone and the Duo's outer screen, switching by
// itself when the Duo folds. Every call goes to the lane's own machine
// (`LaneShareTarget.machine`).

// MARK: - Model

@Observable
@MainActor
final class LaneShareSheetModel {
  let target: LaneShareTarget
  private(set) var list: LaneShareListResult?
  private(set) var loading = false
  /// A blocking cause (signed out, an older brain): the sheet stays read only.
  private(set) var problem: LaneShareFailure?
  var formError: String?
  private(set) var busy: String?
  var toast: ADEToastMessage?
  var email = ""
  var newRights = LaneSharePreset.suggest.rights
  /// Open requests for this lane (join, more access, wake), newest first.
  private(set) var requests: [LaneShareRequest] = []
  /// The lane's knock link and open one-time links.
  private(set) var links: LaneShareLinks?
  /// The machine has links and requests (a newer host).
  private(set) var linksSupported = false
  /// The last read of the link or the requests failed: the sheet keeps what it had and says so.
  private(set) var linksReadFailed = false
  /// Unsaved changes per person.
  private(set) var edits: [String: Edit] = [:]
  /// A high-risk invite or change waiting for "I trust them".
  var pendingHighRisk: PendingHighRisk?
  var pendingRevoke: LaneShareGivenEntry?
  /// A preview's fixture: it never calls a machine.
  @ObservationIgnored private let frozen: Bool
  /// Counts started list reads; only the newest may publish.
  @ObservationIgnored private var loadGeneration = 0

  /// An unsaved change to one person: the rights shown when it was made, and
  /// the rights it set. Only the rights it changed are saved (`changes(from:appliedTo:)`).
  struct Edit {
    var base: LaneShareRights
    var rights: LaneShareRights
  }

  struct PendingHighRisk: Identifiable {
    let id = UUID()
    let who: String
    let reasons: [String]
    let run: () -> Void
  }

  init(
    target: LaneShareTarget,
    sync: SyncService,
    list: LaneShareListResult? = nil,
    requests: [LaneShareRequest] = [],
    links: LaneShareLinks? = nil,
    frozen: Bool = false
  ) {
    self.target = target
    self.frozen = frozen
    self.list = list ?? LaneShareStatusStore.shared.list(for: target.machine, sync: sync)
    self.requests = requests
    self.links = links
    self.linksSupported = frozen ? links != nil : false
  }

  /// The role a new person gets, or nil when set by hand in More options.
  var newRole: LaneShareRole? { LaneShareRole(preset: newRights.matchingPreset?.rawValue) }

  var cliTyping: LaneShareCliTyping? { list?.cliTyping }
  var shares: [LaneShareGivenEntry] { laneShareRows(list?.shares ?? [], laneId: target.laneId) }
  var liveCount: Int { shares.filter(\.isLive).count }
  var atLimit: Bool { liveCount >= laneShareMaxGuests }
  var blocked: Bool { problem?.blocking == true }
  var isBusy: Bool { busy != nil }

  func share(_ grantId: String) -> LaneShareGivenEntry? { shares.first { $0.grantId == grantId } }

  /// The rights a person has now, with the directory's end date.
  func savedRights(_ entry: LaneShareGivenEntry) -> LaneShareRights {
    var rights = (entry.rights ?? LaneSharePreset.watch.rights).forHost(cliTyping)
    rights.limits.endsAt = entry.endsAt
    return rights
  }

  /// The latest saved rights with only this owner's changes on top.
  func shownRights(_ entry: LaneShareGivenEntry) -> LaneShareRights {
    let saved = savedRights(entry)
    guard let edit = edits[entry.grantId] else { return saved }
    return edit.rights.changes(from: edit.base, appliedTo: saved).forHost(cliTyping)
  }

  func setEdit(_ rights: LaneShareRights, for entry: LaneShareGivenEntry) {
    edits[entry.grantId] = Edit(base: savedRights(entry), rights: rights)
    formError = nil
  }

  /// The person's access changed elsewhere since this edit began.
  func editIsStale(_ entry: LaneShareGivenEntry) -> Bool {
    guard let edit = edits[entry.grantId] else { return false }
    return !edit.base.sameRights(savedRights(entry))
  }

  /// Stopped on the machine; the account directory has not recorded it yet.
  func isRevokePending(_ entry: LaneShareGivenEntry) -> Bool {
    LaneShareStatusStore.shared.isRevokePending(entry.grantId)
  }

  func canEdit(_ entry: LaneShareGivenEntry) -> Bool {
    entry.isEditable && !blocked && !isRevokePending(entry)
  }

  /// A change to save, or a share that holds no rights here yet.
  func isDirty(_ entry: LaneShareGivenEntry) -> Bool {
    guard canEdit(entry) else { return false }
    if entry.needsRights { return true }
    guard edits[entry.grantId] != nil else { return false }
    return !shownRights(entry).sameRights(savedRights(entry))
  }

  /// False, with a blocking notice, once the phone's focus moved off the
  /// machine and project this sheet opened on.
  private func scopeIsCurrent(_ sync: SyncService) -> Bool {
    guard sync.laneShareTargetIsCurrent(target) else {
      problem = LaneShareFailure(
        code: "focus_changed",
        message: "This phone switched computer or project. Open sharing again from the lane.",
        blocking: true
      )
      return false
    }
    return true
  }

  func load(sync: SyncService) async {
    guard !frozen, scopeIsCurrent(sync) else { return }
    loadGeneration += 1
    let generation = loadGeneration
    let storeKey = LaneShareStatusStore.key(target.machine, sync: sync)
    loading = true
    defer { if generation == loadGeneration { loading = false } }
    do {
      let result = try await sync.listLaneShares(on: target.machine)
      guard generation == loadGeneration else { return }
      list = result
      if LaneShareStatusStore.key(target.machine, sync: sync) == storeKey {
        LaneShareStatusStore.shared.store(result, forKey: storeKey)
      }
      problem = nil
      // A person who left the list (stopped elsewhere, ended) drops their edit.
      let ids = Set(shares.map(\.grantId))
      edits = edits.filter { ids.contains($0.key) }
      await loadLinksAndRequests(sync: sync, generation: generation)
    } catch let failure as LaneShareFailure {
      guard generation == loadGeneration else { return }
      problem = failure
    } catch {
      guard generation == loadGeneration else { return }
      problem = LaneShareFailure(code: nil, message: SyncUserFacingError.message(for: error), blocking: false)
    }
  }

  // MARK: Invite

  func invite(sync: SyncService) {
    guard !isBusy, !blocked else { return }
    let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
    guard address.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil else {
      formError = "Enter the email address of the person to invite."
      return
    }
    if atLimit {
      formError = "A lane can have \(laneShareMaxGuests) guests. Stop sharing with one to invite another."
      return
    }
    if shares.contains(where: { $0.isLive && $0.receiverEmail?.lowercased() == address.lowercased() }) {
      formError = "\(address) already has access. Change their access below."
      return
    }
    let rights = newRights.forHost(cliTyping)
    let risk = rights.risk
    if risk.level == .high {
      pendingHighRisk = PendingHighRisk(who: address, reasons: risk.reasons) { [weak self] in
        Task { await self?.sendInvite(address, rights: rights, confirmed: true, sync: sync) }
      }
      return
    }
    Task { await sendInvite(address, rights: rights, confirmed: false, sync: sync) }
  }

  private func sendInvite(_ address: String, rights: LaneShareRights, confirmed: Bool, sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "invite"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.createLaneShare(target, receiverEmail: address, rights: rights, confirmHighRisk: confirmed)
      ADEHaptics.success()
      let activated = result.directory?.grant?.state == "active"
      let headline = activated ? "\(address) is in" : (result.directory?.refreshed == true ? "Invite sent again" : "\(address) is invited")
      let detail = activated ? "" : [
        result.directory?.refreshed == true ? nil : "The invite works for 24 hours.",
        laneShareEmailNote(result.directory),
      ].compactMap { $0 }.joined(separator: " ")
      toast = ADEToastMessage(
        text: headline,
        kind: .success,
        action: activated ? nil : result.directory?.link.map { link in ADEToastAction(title: "Copy link") { UIPasteboard.general.string = link } },
        detail: detail.isEmpty ? nil : detail
      )
      email = ""
      // The next person starts fresh: the same role, no end date or privacy left from this invite.
      var next = newRights.withPreset((newRole ?? .feedback).preset)
      next.limits.endsAt = nil
      next.privacy = LaneSharePreset.suggest.rights.privacy
      newRights = next
      await load(sync: sync)
    } catch {
      fail(error)
    }
  }

  // MARK: One person

  func save(_ entry: LaneShareGivenEntry, sync: SyncService) {
    guard !isBusy, !blocked, isDirty(entry) else { return }
    let next = shownRights(entry)
    let nextRisk = next.risk
    let wasHigh = entry.rights.map { $0.risk.level == .high } ?? false
    let run = { [weak self] in
      guard let self else { return }
      Task { await self.sendSave(entry, rights: next, confirmed: nextRisk.level == .high, sync: sync) }
    }
    // Asks when a change RAISES a share to high; a share already confirmed as high keeps that.
    if nextRisk.level == .high && !wasHigh {
      pendingHighRisk = PendingHighRisk(who: entry.guestLabel(fallback: "this person"), reasons: nextRisk.reasons, run: run)
      return
    }
    run()
  }

  private func sendSave(_ entry: LaneShareGivenEntry, rights: LaneShareRights, confirmed: Bool, sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "save"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.updateLaneShareRights(
        grantId: entry.grantId,
        rights: rights,
        endsAtChanged: rights.limits.endsAt != entry.endsAt,
        confirmHighRisk: confirmed,
        on: target.machine
      )
      ADEHaptics.success()
      edits[entry.grantId] = nil
      let detail = [
        (result.appliedConnections ?? 0) > 0 ? "They apply to their open connection now." : nil,
        result.directorySynced == false ? "The account directory did not take the new label yet; \(target.machine.name) enforces the new rights." : nil,
      ].compactMap { $0 }.joined(separator: " ")
      toast = ADEToastMessage(text: "Access saved", kind: .success, detail: detail.isEmpty ? nil : detail)
      await load(sync: sync)
    } catch {
      fail(error)
    }
  }

  /// Returns the resulting grant id (may change if the directory replaced an expired invite).
  @discardableResult
  func resend(_ entry: LaneShareGivenEntry, sync: SyncService) async -> String? {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return nil }
    busy = "resend"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.resendLaneShareInvite(grantId: entry.grantId, on: target.machine)
      ADEHaptics.success()
      toast = ADEToastMessage(
        text: "Invite sent again",
        kind: .success,
        action: result.directory?.link.map { link in ADEToastAction(title: "Copy link") { UIPasteboard.general.string = link } },
        detail: laneShareEmailNote(result.directory) ?? "The invite to \(entry.guestLabel(fallback: "the guest")) works for 24 hours."
      )
      await load(sync: sync)
      return result.grantId
    } catch {
      fail(error)
      return nil
    }
  }

  /// Returns whether the share is gone: stopped on the machine and recorded
  /// by the account directory. Until the directory records it, the person
  /// stays listed as "Removed here" with Stop sharing to retry.
  @discardableResult
  func revoke(_ entry: LaneShareGivenEntry, sync: SyncService) async -> Bool {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return false }
    busy = "revoke"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.revokeLaneShare(grantId: entry.grantId, on: target.machine)
      ADEHaptics.success()
      edits[entry.grantId] = nil
      let recorded = result.directoryRevoked != false
      LaneShareStatusStore.shared.markRevokePending(entry.grantId, !recorded)
      toast = !recorded
        ? ADEToastMessage(
          text: "Stopped on \(target.machine.name)",
          kind: .info,
          detail: "The account directory did not record it yet. Stop sharing again to finish."
        )
        : ADEToastMessage(text: "Stopped sharing with \(entry.guestLabel(fallback: "this guest"))", kind: .success)
      await load(sync: sync)
      return recorded
    } catch {
      fail(error)
      return false
    }
  }

  // MARK: Links and requests

  /// The link and the open requests: a newer host's, read beside the list. A
  /// failure here leaves the sheet as it was (the list is what matters).
  private func loadLinksAndRequests(sync: SyncService, generation: Int) async {
    guard sync.supportsLaneShareLinks(on: target.machine) else {
      linksSupported = false
      return
    }
    async let readLinks = try? sync.laneShareLinks(laneId: target.laneId, on: target.machine)
    async let readRequests = try? sync.laneShareRequests(on: target.machine)
    let (nextLinks, nextRequests) = await (readLinks, readRequests)
    guard generation == loadGeneration else { return }
    linksSupported = true
    linksReadFailed = nextLinks == nil || nextRequests == nil
    if let nextLinks { links = nextLinks }
    if let nextRequests {
      requests = nextRequests
        .filter { $0.laneId == target.laneId && $0.state == "pending" }
        .sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
    }
  }

  /// Lets them in (a join, with the role picked here), gives the upgrade, wakes the computer, or says no.
  func decide(_ request: LaneShareRequest, approve: Bool, role: LaneShareRole?, sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "request:\(request.id)"
    formError = nil
    defer { busy = nil }
    do {
      var wake: String?
      if approve {
        wake = try await sync.approveLaneShareRequest(request.id, role: role, on: target.machine)
      } else {
        try await sync.denyLaneShareRequest(request.id, on: target.machine)
      }
      ADEHaptics.success()
      // A refused wake stays open on the directory, to approve again.
      if wake != "refused" { requests.removeAll { $0.id == request.id } }
      toast = laneShareDecisionToast(request, approve: approve, wake: wake)
      await load(sync: sync)
    } catch {
      fail(error)
    }
  }

  /// Copies the knock link, making it the first time.
  func copyLink(sync: SyncService) async {
    if let url = links?.knock?.url {
      UIPasteboard.general.string = url
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Link copied", kind: .success, detail: "Anyone signed in who opens it can ask to join. You approve each person.")
      return
    }
    await makeKnockLink(reset: false, sync: sync)
  }

  /// A new knock link; the old address stops working.
  func resetLink(sync: SyncService) async {
    await makeKnockLink(reset: true, sync: sync)
  }

  private func makeKnockLink(reset: Bool, sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "link"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.createLaneShareLink(laneId: target.laneId, kind: "knock", role: newRole ?? .feedback, reset: reset, on: target.machine)
      var link = result.link
      if link.url == nil { link.url = result.url }
      links = LaneShareLinks(knock: link, once: links?.once ?? [])
      UIPasteboard.general.string = result.url
      ADEHaptics.success()
      toast = reset
        ? ADEToastMessage(text: "New link copied", kind: .success, detail: "The old link stops working.")
        : ADEToastMessage(text: "Link copied", kind: .success, detail: "Anyone signed in who opens it can ask to join. You approve each person.")
    } catch {
      fail(error)
    }
  }

  /// A link that lets in the first account to open it, within 24 hours. Its address is shown only now.
  func copyOnceLink(sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "link"
    formError = nil
    defer { busy = nil }
    let role = newRole ?? .feedback
    do {
      let result = try await sync.createLaneShareLink(laneId: target.laneId, kind: "once", role: role, on: target.machine)
      links = LaneShareLinks(knock: links?.knock, once: (links?.once ?? []) + [result.link])
      UIPasteboard.general.string = result.url
      ADEHaptics.success()
      toast = ADEToastMessage(text: "One-time link copied", kind: .success, detail: "It lets in the first account that opens it, as \(role.title), within 24 hours.")
    } catch {
      fail(error)
    }
  }

  func turnOffLink(sync: SyncService) async {
    guard let linkId = links?.knock?.id, !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "link"
    formError = nil
    defer { busy = nil }
    do {
      try await sync.revokeLaneShareLink(linkId: linkId, on: target.machine)
      links = LaneShareLinks(knock: nil, once: links?.once ?? [])
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Link turned off", kind: .info, detail: "Whoever has it can no longer ask to join.")
    } catch {
      fail(error)
    }
  }

  private func fail(_ error: Error) {
    ADEHaptics.error()
    if let failure = error as? LaneShareFailure {
      if failure.blocking { problem = failure }
      formError = failure.message
    } else {
      formError = SyncUserFacingError.message(for: error)
    }
  }
}

// MARK: - Sheet

struct LaneShareSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var model: LaneShareSheetModel
  @FocusState private var emailFocused: Bool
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
        inviteSection
        peopleSection
        linkSection
      }
      .adeSettingsList()
      .refreshable { await model.load(sync: syncService) }
      .navigationTitle("Share \(model.target.laneName)")
      .navigationBarTitleDisplayMode(.inline)
      .navigationSubtitleIfAvailable("On \(model.target.machine.name)")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          // The system's × close button: compact in the sheet and in the side pane.
          Button(role: .close) { close() }
        }
      }
      .navigationDestination(for: LaneSharePersonRoute.self) { route in
        LaneSharePersonScreen(model: model, grantId: route.grantId)
      }
      .task { await model.load(sync: syncService) }
    }
    // The focused computer or the open project changed under a sheet of the
    // focused computer's lane: close it rather than act on the new focus.
    .onChange(of: syncService.laneShareFocusScope) { _, _ in
      if !syncService.laneShareTargetIsCurrent(model.target) { close() }
    }
    .laneShareHighRiskAlert(model: model)
    .laneShareRevokeConfirmation($model.pendingRevoke, model: model, sync: syncService)
    .adeToast($model.toast)
  }

  private func close() {
    if let onClose { onClose() } else { dismiss() }
  }

  // MARK: Invite

  /// One row, the address and the role, like the computer's Share menu. The
  /// risk, "More options" and Send show once there is someone to invite, so
  /// requests and people stay in view at half height.
  @ViewBuilder
  private var inviteSection: some View {
    let typing = !model.email.trimmingCharacters(in: .whitespaces).isEmpty
    Section {
      HStack(spacing: 10) {
        TextField(
          model.atLimit ? "\(laneShareMaxGuests) people have access, the most a lane can have" : "Email address",
          text: $model.email
        )
        .keyboardType(.emailAddress)
        .textContentType(.emailAddress)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.send)
        .focused($emailFocused)
        .onSubmit { model.invite(sync: syncService) }
        .onChange(of: model.email) { _, _ in model.formError = nil }
        .disabled(inviteDisabled || model.atLimit)
        .accessibilityLabel("Email address to invite")
        LaneShareRoleMenu(role: model.newRole, disabled: inviteDisabled) { role in
          model.newRights = model.newRights.withPreset(role.preset)
        }
      }
      .adeSettingsListRow()

      if typing || model.newRole == nil {
        LaneShareRiskLine(rights: model.newRights.forHost(model.cliTyping))
          .adeSettingsListRow()
        LaneShareMoreOptionsLink(rights: $model.newRights, cliTyping: model.cliTyping, disabled: inviteDisabled)
          .adeSettingsListRow()
      }

      if let formError = model.formError, !model.blocked {
        Label(formError, systemImage: "exclamationmark.triangle.fill")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.warning)
          .fixedSize(horizontal: false, vertical: true)
          .adeSettingsListRow()
      }
    } header: {
      ADESettingsHeader("Add people", hint: "They get an email with a link. Your lane, chats and sign-ins stay on \(model.target.machine.name).")
    }

    if typing {
      // Its own section, so the card above closes with its rounded corners.
      Section {
        Button {
          emailFocused = false
          model.invite(sync: syncService)
        } label: {
          HStack(spacing: 8) {
            if model.busy == "invite" { ProgressView().controlSize(.small).tint(.white) }
            Text("Send invite")
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        .disabled(inviteDisabled || model.atLimit)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
      }
    }
  }

  private var inviteDisabled: Bool {
    model.blocked || model.isBusy || (model.loading && model.list == nil)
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
            Label("Couldn’t read requests and the link. Tap to try again.", systemImage: "exclamationmark.triangle")
              .font(.subheadline)
              .foregroundStyle(ADEColor.warning)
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
            onApprove: { role in Task { await model.decide(request, approve: true, role: role, sync: syncService) } },
            onDeny: { Task { await model.decide(request, approve: false, role: nil, sync: syncService) } }
          )
          .adeSettingsListRow()
        }
      } header: {
        ADESettingsHeader("Requests", hint: "Nothing changes until you say so.")
      }
    }
  }

  // MARK: People

  @ViewBuilder
  private var peopleSection: some View {
    Section {
      if model.list == nil && model.problem == nil {
        HStack(spacing: 10) {
          ProgressView().controlSize(.small)
          Text("Reading who has access…")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .adeSettingsListRow()
      } else if model.list == nil {
        // The first read failed: the notice above says why, with Try again.
        EmptyView()
      } else if model.shares.isEmpty {
        Text("Only you can see this lane. Add someone above, or send them the link below.")
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .adeSettingsListRow()
      } else {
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
      }
    } header: {
      ADESettingsHeader("People with access")
    }
  }

  // MARK: Link

  @ViewBuilder
  private var linkSection: some View {
    if model.linksSupported {
      let knock = model.links?.knock
      Section {
        // One line when the pane is wide enough; on a narrow sheet the
        // buttons drop under the words instead of squeezing them.
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 12) {
            linkSummary(knock: knock, oneLine: true)
            Spacer(minLength: 4)
            linkActions(knock: knock)
          }
          VStack(alignment: .leading, spacing: 10) {
            linkSummary(knock: knock, oneLine: false)
            HStack(spacing: 8) {
              Spacer(minLength: 0)
              linkActions(knock: knock)
            }
          }
        }
        .adeSettingsListRow()
      } footer: {
        if let count = model.links?.once.count, count > 0 {
          Text("\(count) one-time link\(count == 1 ? "" : "s") open. Each lets in the first account that opens it, within 24 hours.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
    }
  }
}

extension LaneShareSheet {
  fileprivate func linkSummary(knock: LaneShareLink?, oneLine: Bool) -> some View {
    HStack(spacing: 12) {
      Image(systemName: "link")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 32, height: 32)
        .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(knock != nil ? "Anyone with the link can ask to join" : "Share with a link")
          .font(.system(size: 14.5, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(oneLine ? 1 : nil)
          .fixedSize(horizontal: oneLine, vertical: !oneLine)
        Text(knock.map { "People who open it ask for \((LaneShareRole(preset: $0.preset) ?? .feedback).title). You approve each person." } ?? "People who open it ask you first.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(oneLine ? 1 : nil)
          .fixedSize(horizontal: oneLine, vertical: !oneLine)
      }
    }
  }

  fileprivate func linkActions(knock: LaneShareLink?) -> some View {
    HStack(spacing: 4) {
      Button(model.busy == "link" ? "Copying…" : "Copy link") {
        Task { await model.copyLink(sync: syncService) }
      }
      .buttonStyle(ADEKitButtonStyle())
      .fixedSize()
      .disabled(model.blocked || model.isBusy)
      ADEMenu {
        if let url = knock?.url.flatMap(URL.init(string:)) {
          ShareLink(item: url) { Label("Share…", systemImage: "square.and.arrow.up") }
        }
        Button {
          Task { await model.copyOnceLink(sync: syncService) }
        } label: {
          Label("Copy a one-time link (\((model.newRole ?? .feedback).title))", systemImage: "1.circle")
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
          .frame(width: 34, height: 34)
          .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
          .frame(width: 44, height: 44)
          .contentShape(Rectangle())
      }
      .accessibilityLabel("More link options")
      .disabled(model.blocked || model.isBusy)
    }
  }
}

// MARK: - Confirmations

private extension View {
  func laneShareHighRiskAlert(model: LaneShareSheetModel) -> some View {
    alert(
      "Confirm high risk share",
      isPresented: Binding(
        get: { model.pendingHighRisk != nil },
        set: { if !$0 { model.pendingHighRisk = nil } }
      ),
      presenting: model.pendingHighRisk
    ) { pending in
      Button("I trust \(pending.who), share", role: .destructive) {
        model.pendingHighRisk = nil
        pending.run()
      }
      Button("Cancel", role: .cancel) { model.pendingHighRisk = nil }
    } message: { pending in
      Text("These rights let this person act on your computer:\n\n" + pending.reasons.map { "• \($0)" }.joined(separator: "\n"))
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
      "Stop sharing with \(pending.wrappedValue?.guestLabel(fallback: "this guest") ?? "this guest")?",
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
      Text("They lose access to this lane now. A turn they started keeps running.")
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
  func laneShareHeaderState(laneId: String, laneName: String) -> LaneShareHeaderState? {
    guard let target = laneShareTarget(laneId: laneId, laneName: laneName) else { return nil }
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
  /// Reads the lane machine's share list when a chat of the lane opens, at
  /// most once a minute per machine (`LaneShareStatusStore.staleAfter`).
  func laneShareStatusRefresh(laneId: String?, sync: SyncService) -> some View {
    task(id: "\(laneId ?? "")|\(sync.activeProjectId ?? "")") {
      guard let laneId, !laneId.isEmpty,
            let target = sync.laneShareTarget(laneId: laneId, laneName: "") else { return }
      LaneShareStatusStore.shared.refreshIfStale(target.machine, sync: sync)
    }
  }
}
