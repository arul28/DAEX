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
  /// The invite field: an email address, or `@login` of a GitHub collaborator.
  var email = "" {
    didSet {
      guard email != oldValue else { return }
      formError = nil
      if let picked = selectedCollaborator, email.trimmingCharacters(in: .whitespaces) != "@\(picked.login)" {
        selectedCollaborator = nil
      }
    }
  }
  var newRights = LaneSharePreset.suggest.rights
  /// The repository's collaborators, for `@github` invites (empty when the host can't list them).
  private(set) var collaborators: [LaneShareCollaborator] = []
  /// The collaborator picked from the suggestions.
  private(set) var selectedCollaborator: LaneShareCollaborator?
  /// A DAEX Cloud lane's guest-wake allowance; nil when not a cloud lane or the host can't say.
  private(set) var laneSettings: LaneShareLaneSettings?
  @ObservationIgnored private var extrasLoaded = false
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
    // New people start at this account's default access (Settings › Sharing).
    if !frozen, let defaults = LaneShareGuestStore.shared.defaultRights {
      self.newRights = defaults.rights
    }
  }

  /// The role a new person gets, or nil when set by hand in More options.
  var newRole: LaneShareRole? { LaneShareRole(preset: newRights.matchingPreset?.rawValue) }

  /// The rights new people get start agent turns on the main checkout: say so inline.
  var showsMainCheckoutWarning: Bool { target.isPrimary && newRights.startsAgentWork }

  /// Collaborators matching what is typed: every one after a bare `@`, else
  /// those whose login starts with or contains the text (at most five).
  var suggestions: [LaneShareCollaborator] {
    guard selectedCollaborator == nil, !collaborators.isEmpty else { return [] }
    let typed = email.trimmingCharacters(in: .whitespaces)
    guard !typed.isEmpty, !typed.contains(" ") else { return [] }
    let query = (typed.hasPrefix("@") ? String(typed.dropFirst()) : typed).lowercased()
    if typed.hasPrefix("@") && query.isEmpty { return Array(collaborators.prefix(5)) }
    guard !query.contains("@") else { return [] }
    let starts = collaborators.filter { $0.login.lowercased().hasPrefix(query) }
    let contains = collaborators.filter { !$0.login.lowercased().hasPrefix(query) && $0.login.lowercased().contains(query) }
    return Array((starts + contains).prefix(5))
  }

  /// Whom Invite sends to now: the picked collaborator, an exact `@login`, or a valid address.
  enum Receiver: Equatable {
    case email(String)
    case github(LaneShareGithubReceiver)

    var label: String {
      switch self {
      case .email(let address): return address
      case .github(let receiver): return "@\(receiver.login)"
      }
    }
  }

  var receiver: Receiver? {
    if let selectedCollaborator { return .github(selectedCollaborator.receiver) }
    let typed = email.trimmingCharacters(in: .whitespacesAndNewlines)
    if typed.hasPrefix("@") {
      let login = String(typed.dropFirst()).lowercased()
      return collaborators.first { $0.login.lowercased() == login }.map { .github($0.receiver) }
    }
    guard typed.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil else { return nil }
    return .email(typed)
  }

  func pickCollaborator(_ collaborator: LaneShareCollaborator) {
    email = "@\(collaborator.login)"
    selectedCollaborator = collaborator
    formError = nil
  }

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
        message: "Switched computer or project. Reopen sharing from the lane.",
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
    guard let receiver else {
      let typed = email.trimmingCharacters(in: .whitespaces)
      formError = typed.hasPrefix("@")
        ? "Pick a collaborator from the list, or enter an email."
        : "Enter an email address or @github handle."
      return
    }
    if atLimit {
      formError = "Guest limit reached (\(laneShareMaxGuests)). Remove someone to invite another."
      return
    }
    let already: Bool
    switch receiver {
    case .email(let address):
      already = shares.contains { $0.isLive && $0.receiverEmail?.lowercased() == address.lowercased() }
    case .github(let github):
      already = shares.contains { $0.isLive && $0.receiverGithubLogin?.lowercased() == github.login.lowercased() }
    }
    if already {
      formError = "\(receiver.label) already has access."
      return
    }
    let rights = newRights.forHost(cliTyping)
    let risk = rights.risk
    if risk.level == .high {
      pendingHighRisk = PendingHighRisk(who: receiver.label, reasons: risk.reasons) { [weak self] in
        Task { await self?.sendInvite(receiver, rights: rights, confirmed: true, sync: sync) }
      }
      return
    }
    Task { await sendInvite(receiver, rights: rights, confirmed: false, sync: sync) }
  }

  private func sendInvite(_ receiver: Receiver, rights: LaneShareRights, confirmed: Bool, sync: SyncService) async {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return }
    busy = "invite"
    formError = nil
    defer { busy = nil }
    do {
      let result: LaneShareCreateResult
      switch receiver {
      case .email(let address):
        result = try await sync.createLaneShare(target, receiverEmail: address, rights: rights, confirmHighRisk: confirmed)
      case .github(let github):
        result = try await sync.createLaneShare(target, receiverGithub: github, rights: rights, confirmHighRisk: confirmed)
      }
      ADEHaptics.success()
      let who = receiver.label
      let activated = result.directory?.grant?.state == "active"
      let headline = activated ? "\(who) added" : (result.directory?.refreshed == true ? "Invite resent" : "Invited \(who)")
      let detail = activated ? "" : [
        result.directory?.refreshed == true ? nil : "Invite expires in 24 hours.",
        laneShareEmailNote(result.directory),
      ].compactMap { $0 }.joined(separator: " ")
      toast = ADEToastMessage(
        text: headline,
        kind: .success,
        action: activated ? nil : result.directory?.link.map { link in ADEToastAction(title: "Copy link") { UIPasteboard.general.string = link } },
        detail: detail.isEmpty ? nil : detail
      )
      email = ""
      selectedCollaborator = nil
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

  // MARK: Access for new people

  /// Picks the role new people get. An existing knock link asks for the new
  /// role from now on, in place (its address stays), as on the computer.
  func selectRole(_ role: LaneShareRole, sync: SyncService) {
    guard newRole != role else { return }
    newRights = newRights.withPreset(role.preset)
    formError = nil
    guard !frozen, let knock = links?.knock, LaneShareRole(preset: knock.preset) != role,
          !blocked, sync.laneShareTargetIsCurrent(target) else { return }
    var updated = knock
    updated.preset = role.preset.rawValue
    links = LaneShareLinks(knock: updated, once: links?.once ?? [])
    Task {
      do {
        let result = try await sync.updateLaneShareKnockLinkRole(laneId: target.laneId, role: role, on: target.machine)
        var link = result.link
        if link.url == nil { link.url = result.url }
        // A later pick won while this waited: keep that one.
        guard newRole == role else { return }
        links = LaneShareLinks(knock: link, once: links?.once ?? [])
      } catch {
        // The link keeps asking for its old role; say so rather than pretend.
        if newRole == role {
          links = LaneShareLinks(knock: knock, once: links?.once ?? [])
          fail(error)
        }
      }
    }
  }

  /// A DAEX Cloud lane: guests may ask to wake its computer.
  func isCloudLane(sync: SyncService) -> Bool {
    sync.isCloudFleetKey(target.machine.isFocused ? sync.focusedMachineKey : target.machine.id)
  }

  /// Collaborators and, on a cloud lane, the guest-wake allowance: read once per sheet, quietly.
  func loadExtras(sync: SyncService) async {
    guard !frozen, !extrasLoaded, sync.laneShareTargetIsCurrent(target) else { return }
    extrasLoaded = true
    async let readCollaborators = sync.listLaneShareCollaborators(on: target.machine)
    if isCloudLane(sync: sync) {
      laneSettings = try? await sync.laneShareSettings(laneId: target.laneId, on: target.machine)
    }
    let found = await readCollaborators
    collaborators = found.sorted { $0.login.lowercased() < $1.login.lowercased() }
  }

  func setGuestWake(_ on: Bool, sync: SyncService) async {
    guard !frozen, !blocked, var current = laneSettings, current.guestWake != on, scopeIsCurrent(sync) else { return }
    current.guestWake = on
    let previous = laneSettings
    laneSettings = current
    do {
      laneSettings = try await sync.setLaneShareSettings(laneId: target.laneId, guestWake: on, on: target.machine)
      ADEHaptics.light()
    } catch {
      laneSettings = previous
      fail(error)
    }
  }

  /// Reads only the open requests, for the sheet's 5 s poll. Quiet: a failure keeps what shows.
  func refreshRequests(sync: SyncService) async {
    guard !frozen, linksSupported, !isBusy, sync.laneShareTargetIsCurrent(target),
          let next = try? await sync.laneShareRequests(on: target.machine) else { return }
    let pending = next
      .filter { $0.laneId == target.laneId && $0.state == "pending" }
      .sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
    if pending != requests {
      if pending.count > requests.count { ADEHaptics.light() }
      requests = pending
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
        (result.appliedConnections ?? 0) > 0 ? "Applied to their live session." : nil,
        result.directorySynced == false ? "Directory sync pending; \(target.machine.name) enforces the new access." : nil,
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
        text: "Invite resent",
        kind: .success,
        action: result.directory?.link.map { link in ADEToastAction(title: "Copy link") { UIPasteboard.general.string = link } },
        detail: laneShareEmailNote(result.directory) ?? "Expires in 24 hours."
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
          text: "Removed on \(target.machine.name)",
          kind: .info,
          detail: "Directory sync pending. Stop sharing again to finish."
        )
        : ADEToastMessage(text: "Stopped sharing with \(entry.guestLabel(fallback: "guest"))", kind: .success)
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

  /// Copies the knock link, making it the first time. True once copied.
  @discardableResult
  func copyLink(sync: SyncService) async -> Bool {
    guard let url = await knockLinkURL(sync: sync) else { return false }
    UIPasteboard.general.string = url.absoluteString
    ADEHaptics.success()
    return true
  }

  /// The knock link's address, making the link the first time (no toast: the share sheet or Copy says it).
  func knockLinkURL(sync: SyncService) async -> URL? {
    if let url = links?.knock?.url.flatMap(URL.init(string:)) { return url }
    return await makeKnockLink(reset: false, sync: sync).flatMap(URL.init(string:))
  }

  /// A new knock link; the old address stops working.
  func resetLink(sync: SyncService) async {
    guard let url = await makeKnockLink(reset: true, sync: sync) else { return }
    UIPasteboard.general.string = url
    ADEHaptics.success()
    toast = ADEToastMessage(text: "New link copied", kind: .success, detail: "Previous link disabled.")
  }

  private func makeKnockLink(reset: Bool, sync: SyncService) async -> String? {
    guard !isBusy, !blocked, scopeIsCurrent(sync) else { return nil }
    busy = "link"
    formError = nil
    defer { busy = nil }
    do {
      let result = try await sync.createLaneShareLink(laneId: target.laneId, kind: "knock", role: newRole ?? .feedback, reset: reset, on: target.machine)
      var link = result.link
      if link.url == nil { link.url = result.url }
      links = LaneShareLinks(knock: link, once: links?.once ?? [])
      return result.url
    } catch {
      fail(error)
      return nil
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
      toast = ADEToastMessage(text: "One-time link copied", kind: .success, detail: "Grants \(role.title) access to the first person who opens it (24h).")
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
      toast = ADEToastMessage(text: "Link turned off", kind: .info, detail: "People with this link can no longer request access.")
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

/// A URL handed to the system share sheet.
private struct LaneShareShareItem: Identifiable {
  let url: URL
  var id: String { url.absoluteString }
}

struct LaneShareSheet: View {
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
      .refreshable { await model.load(sync: syncService) }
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

  var body: some View {
    Group {
      if let url = collaborator.avatarUrl.flatMap(URL.init(string:)), url.scheme == "https" {
        AsyncImage(url: url) { phase in
          if let image = phase.image {
            image.resizable().scaledToFill()
          } else {
            LaneShareMonogramView(name: "@\(collaborator.login)", seed: collaborator.login.lowercased(), size: size)
          }
        }
      } else {
        LaneShareMonogramView(name: "@\(collaborator.login)", seed: collaborator.login.lowercased(), size: size)
      }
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
      Button("Trust \(pending.who) and share", role: .destructive) {
        model.pendingHighRisk = nil
        pending.run()
      }
      Button("Cancel", role: .cancel) { model.pendingHighRisk = nil }
    } message: { pending in
      Text("This access lets \(pending.who) act on your computer:\n\n" + pending.reasons.map { "• \($0)" }.joined(separator: "\n"))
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
