import Foundation
import os
import SwiftUI
import UIKit

private let laneShareSheetLog = Logger(subsystem: "com.ade.ios", category: "laneShareSheet")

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
  var newRights = LaneSharePreset.suggest.rights {
    didSet {
      if !applyingDefaults && newRights != oldValue {
        userCustomizedNewRights = true
      }
    }
  }
  /// The repository's collaborators, for `@github` invites (empty when the host can't list them).
  private(set) var collaborators: [LaneShareCollaborator] = []
  /// The collaborator picked from the suggestions.
  private(set) var selectedCollaborator: LaneShareCollaborator?
  /// A DAEX Cloud lane's guest-wake allowance; nil when not a cloud lane or the host can't say.
  private(set) var laneSettings: LaneShareLaneSettings?
  @ObservationIgnored private var collaboratorsLoaded = false
  @ObservationIgnored private var laneSettingsLoaded = false
  @ObservationIgnored private var userCustomizedNewRights = false
  @ObservationIgnored private var applyingDefaults = false
  @ObservationIgnored private var guestWakeGeneration = 0
  @ObservationIgnored private var knockRoleGeneration = 0
  @ObservationIgnored private var confirmedGuestWake: LaneShareLaneSettings?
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
      self.applyingDefaults = true
      self.newRights = defaults.rights
      self.applyingDefaults = false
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

  // Both the keyboard and the button submit here, including shares that
  // don't need a high-risk confirmation. Deny and Stop sharing stay usable.
  private func canVerifyRecipient(_ label: String) -> Bool {
    guard StreamerMode.hidesAddress(label) else { return true }
    formError = "Stop sharing your screen and turn off Streamer mode to verify the email address."
    return false
  }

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
    guard canVerifyRecipient(receiver.label) else { return }
    let already: Bool
    switch receiver {
    case .email(let address):
      already = shares.contains { $0.isLive && $0.receiverEmail?.lowercased() == address.lowercased() }
    case .github(let github):
      already = shares.contains { $0.isLive && $0.receiverGithubLogin?.lowercased() == github.login.lowercased() }
    }
    if already {
      formError = "\(StreamerMode.participant(receiver.label)) already has access."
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
      let who = StreamerMode.participant(receiver.label)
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
      // The next person starts fresh: the same role, no end date, restoring this account's privacy defaults.
      var next = newRights.withPreset((newRole ?? .feedback).preset)
      next.limits.endsAt = nil
      next.privacy = LaneShareGuestStore.shared.defaultRights?.rights.privacy ?? LaneSharePreset.suggest.rights.privacy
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
    userCustomizedNewRights = true
    guard newRole != role else { return }
    newRights = newRights.withPreset(role.preset)
    formError = nil
    guard !frozen, let knock = links?.knock, LaneShareRole(preset: knock.preset) != role,
          !blocked, sync.laneShareTargetIsCurrent(target) else { return }
    knockRoleGeneration += 1
    let gen = knockRoleGeneration
    var updated = knock
    updated.preset = role.preset.rawValue
    links = LaneShareLinks(knock: updated, once: links?.once ?? [])
    Task {
      do {
        let result = try await sync.updateLaneShareKnockLinkRole(laneId: target.laneId, role: role, on: target.machine)
        var link = result.link
        if link.url == nil { link.url = result.url }
        // A later pick won while this waited: keep that one.
        guard gen == knockRoleGeneration else { return }
        links = LaneShareLinks(knock: link, once: links?.once ?? [])
      } catch {
        // The link keeps asking for its old role; say so rather than pretend.
        if gen == knockRoleGeneration {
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

  /// Collaborators, default rights (on cold open), and, on a cloud lane,
  /// the guest-wake allowance: retries any optional read that failed previously.
  func loadExtras(sync: SyncService) async {
    guard !frozen, sync.laneShareTargetIsCurrent(target) else { return }
    let needCollaborators = !collaboratorsLoaded
    let needSettings = !laneSettingsLoaded && isCloudLane(sync: sync)
    let guestStore = LaneShareGuestStore.shared
    let needDefaults = guestStore.defaultRights == nil
    guard needCollaborators || needSettings || needDefaults else { return }

    async let readCollaborators: [LaneShareCollaborator]? = needCollaborators
      ? await sync.listLaneShareCollaboratorsOrNil(on: target.machine)
      : nil
    if needDefaults {
      _ = await guestStore.loadDefaultRights()
    }
    if !userCustomizedNewRights, let defaults = guestStore.defaultRights {
      applyingDefaults = true
      newRights = defaults.rights
      applyingDefaults = false
    }
    if needSettings {
      do {
        let settings = try await sync.laneShareSettings(laneId: target.laneId, on: target.machine)
        laneSettings = settings
        confirmedGuestWake = settings
        laneSettingsLoaded = true
      } catch {
        laneShareSheetLog.warning("loadExtras laneShareSettings failed: \(error.localizedDescription, privacy: .public)")
      }
    }
    if let found = await readCollaborators {
      collaborators = found.sorted { $0.login.lowercased() < $1.login.lowercased() }
      collaboratorsLoaded = true
    }
  }

  func setGuestWake(_ on: Bool, sync: SyncService) async {
    guard !frozen, !blocked, var current = laneSettings, current.guestWake != on, scopeIsCurrent(sync) else { return }
    guestWakeGeneration += 1
    let gen = guestWakeGeneration
    if confirmedGuestWake == nil { confirmedGuestWake = current }
    current.guestWake = on
    laneSettings = current
    do {
      let updated = try await sync.setLaneShareSettings(laneId: target.laneId, guestWake: on, on: target.machine)
      confirmedGuestWake = updated
      guard gen == guestWakeGeneration else { return }
      laneSettings = updated
      ADEHaptics.light()
    } catch {
      if gen == guestWakeGeneration {
        laneSettings = confirmedGuestWake
        fail(error)
      }
    }
  }

  /// Reads only the open requests, for the sheet's 5 s poll. Quiet: a failure keeps what shows.
  func refreshRequests(sync: SyncService) async {
    guard !frozen, linksSupported, !isBusy, sync.laneShareTargetIsCurrent(target) else { return }
    let next: [LaneShareRequest]
    do {
      next = try await sync.laneShareRequests(on: target.machine)
    } catch {
      laneShareSheetLog.warning("refreshRequests failed: \(error.localizedDescription, privacy: .public)")
      return
    }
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
    guard !isBusy, !blocked, isDirty(entry), canVerifyRecipient(entry.displayName) else { return }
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
    guard let email = entry.receiverEmail?.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty else {
      return nil
    }
    guard !isBusy, !blocked, scopeIsCurrent(sync), canVerifyRecipient(entry.displayName) else { return nil }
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
        : ADEToastMessage(text: "Stopped sharing with \(StreamerMode.participant(entry.guestLabel(fallback: "guest")))", kind: .success)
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
    async let readLinks: LaneShareLinks? = {
      do {
        return try await sync.laneShareLinks(laneId: target.laneId, on: target.machine)
      } catch {
        laneShareSheetLog.warning("loadLinksAndRequests laneShareLinks failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }()
    async let readRequests: [LaneShareRequest]? = {
      do {
        return try await sync.laneShareRequests(on: target.machine)
      } catch {
        laneShareSheetLog.warning("loadLinksAndRequests laneShareRequests failed: \(error.localizedDescription, privacy: .public)")
        return nil
      }
    }()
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
