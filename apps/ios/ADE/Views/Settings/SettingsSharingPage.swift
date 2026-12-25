import SwiftUI

/// Settings › Sharing on the phone, read from the account directory
/// (`LaneShareGuestStore`), so every project, an offline computer's lanes and
/// DAEX Cloud lanes show, as on the computer. Four sections:
///
/// 1. Needs your action (`sharing-requests`, the Hub pill's and the request
///    push's anchor): invites to accept, and people asking to join, for more
///    access or to wake a computer. Let in goes to the lane's own computer
///    when it is live; ✕ works offline through the directory.
/// 2. Shared with you: lanes you can open, and your own requests still waiting.
/// 3. Lanes you shared, by project and lane: a live computer's lane opens its
///    share sheet; a swipe stops sharing through the directory, offline too.
/// 4. Default access for new people, and what guests see of your setup.
struct SettingsSharingPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var toast: ADEToastMessage?
  /// The row whose answer is on its way (`invite:<id>`, `request:<id>`, `leave:<id>`, ...).
  @State private var running: String?
  @State private var sheetTarget: LaneShareTarget?
  @State private var pendingLeave: LaneShareReceivedEntry?
  @State private var pendingStop: LaneShareGivenEntry?
  /// Requests answered here: a refresh that started before the answer can't bring them back.
  @State private var answeredRequestIds: Set<String> = []
  @State private var loadingDefaults = false

  init(syncService: SyncService) {
    self.syncService = syncService
  }

  /// The request push's and the Hub pill's anchor (`daex://lane-share-request/<id>`).
  static let requestsAnchor = "sharing-requests"

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    ScrollViewReader { proxy in
      page
        .task {
          loadingDefaults = store.defaultRights == nil
          await store.refreshAll(force: true)
          if store.defaultRights == nil { await store.loadDefaultRights() }
          loadingDefaults = false
          scrollToRequestsIfAsked(proxy)
        }
        .onChange(of: syncService.settingsRequestedAnchor) { _, _ in
          Task {
            await store.refreshAll(force: true)
            scrollToRequestsIfAsked(proxy)
          }
        }
    }
  }

  private var page: some View {
    List {
      if let problem = store.problem, store.lastRefreshedAt == nil || !store.isLoading {
        Section {
          ADESettingsNotice(
            message: problem.message,
            tone: .warn,
            actionTitle: "Try again",
            action: { Task { await store.refreshAll(force: true) } }
          )
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets())
        }
      }
      needsActionSection
      sharedWithYouSection
      lanesYouSharedSection
      SettingsSharingDefaultsSection(
        toast: $toast,
        loadingDefaults: store.defaultRights == nil && (loadingDefaults || store.isLoading)
      )
    }
    .adeSettingsList()
    .adeSettingsPageTitle(SettingsRoute.sharing.title)
    .refreshable { await store.refreshAll(force: true) }
    .overlay {
      if store.isLoading && store.lastRefreshedAt == nil && store.received.isEmpty && store.given.isEmpty {
        ProgressView().controlSize(.regular)
      }
    }
    .sheet(item: $sheetTarget, onDismiss: {
      // A change in the sheet: read the directory again.
      Task { await store.refreshAll(force: true) }
    }) { target in
      LaneShareSheet(target: target)
    }
    .alert(
      "Leave \(pendingLeave?.laneDisplayName ?? "this lane")?",
      isPresented: Binding(get: { pendingLeave != nil }, set: { if !$0 { pendingLeave = nil } }),
      presenting: pendingLeave
    ) { entry in
      Button("Leave", role: .destructive) {
        pendingLeave = nil
        Task { await leave(entry) }
      }
      Button("Cancel", role: .cancel) { pendingLeave = nil }
    } message: { entry in
      Text("You'll lose access immediately. \(StreamerMode.participant(entry.ownerDisplayName)) can invite you again.")
    }
    .alert(
      "Stop sharing with \(StreamerMode.participant(pendingStop?.guestLabel(fallback: "this guest") ?? "this guest"))?",
      isPresented: Binding(get: { pendingStop != nil }, set: { if !$0 { pendingStop = nil } }),
      presenting: pendingStop
    ) { entry in
      Button("Stop sharing", role: .destructive) {
        pendingStop = nil
        Task { await stopSharing(entry) }
      }
      Button("Cancel", role: .cancel) { pendingStop = nil }
    } message: { _ in
      Text("They lose access right away. Running turns will finish.")
    }
    .adeToast($toast)
  }

  private func scrollToRequestsIfAsked(_ proxy: ScrollViewProxy) {
    guard syncService.settingsRequestedAnchor == Self.requestsAnchor else { return }
    syncService.settingsRequestedAnchor = nil
    guard store.actionNeededCount > 0 else { return }
    withAnimation(.easeInOut(duration: 0.25)) { proxy.scrollTo(Self.requestsAnchor, anchor: .top) }
  }

  // MARK: 1. Needs your action

  private var incomingRequests: [LaneShareRequest] {
    store.pendingIncomingRequests.filter { !answeredRequestIds.contains($0.id) }
  }

  @ViewBuilder
  private var needsActionSection: some View {
    let invites = store.pendingInvites
    let requests = incomingRequests
    if !invites.isEmpty || !requests.isEmpty || store.pendingInvitesUnavailable {
      Section {
        if store.pendingInvitesUnavailable {
          ADESettingsNotice(message: "Couldn’t load pending invites. Pull to retry.", tone: .warn)
            .adeSettingsListRow()
        }
        ForEach(invites) { invite in
          SettingsSharingInviteRow(
            entry: invite,
            busy: running == "invite:\(invite.grantId)",
            disabled: running != nil,
            onDecline: { Task { await decline(invite) } },
            onAccept: { Task { await accept(invite) } }
          )
          .adeSettingsListRow(insets: EdgeInsets(top: 13, leading: ADEKit.inset, bottom: 11, trailing: ADEKit.inset))
        }
        ForEach(requests) { request in
          let isWake = request.kind == "wake"
          let liveMachine = isWake
            ? ProjectCopyMachine.everyLiveCopy(sync: syncService).first
            : syncService.laneShareLiveMachine(accountMachineKey: request.machineKey, laneId: request.laneId)
          let sameProject = isWake || syncService.laneShareMatchesOpenProject(repoKey: request.repoKey)
          let machine = sameProject ? liveMachine : nil
          let differentProjectName: String? = (!isWake && liveMachine != nil && !sameProject)
            ? (request.projectLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            : nil
          let offlineName: String? = liveMachine == nil
            ? (isWake ? "Computer offline" : (syncService.laneShareMachineName(accountMachineKey: request.machineKey)
              ?? syncService.laneShareLiveCopies(accountMachineKey: request.machineKey, laneId: request.laneId).first?.name
              ?? "Computer offline"))
            : nil
          LaneShareRequestRow(
            request: request,
            context: request.laneLabel,
            busy: running == "request:\(request.id)",
            disabled: running != nil,
            offlineMachineName: offlineName,
            differentProjectName: differentProjectName,
            isPrimaryLane: syncService.laneShareLaneIsPrimary(laneId: request.laneId, laneName: request.laneLabel, loaded: nil),
            onApprove: { role in
              guard let machine else { return }
              Task { await approve(request, role: role, on: machine) }
            },
            onDeny: { Task { await deny(request, on: machine) } }
          )
          .adeSettingsListRow(insets: EdgeInsets(top: 13, leading: ADEKit.inset, bottom: 11, trailing: ADEKit.inset))
        }
      } header: {
        ADESettingsHeader(title: "Needs your action", inList: true, trailing: {
          LaneShareWaitingChip(count: invites.count + requests.count)
        })
      }
      .id(Self.requestsAnchor)
    }
  }

  // MARK: 2. Shared with you

  @ViewBuilder
  private var sharedWithYouSection: some View {
    let active = store.activeShares
    let waiting = store.pendingOutgoingRequests
    Section {
      if active.isEmpty && waiting.isEmpty {
        SettingsSharingEmptyRow(
          symbol: "person.2",
          text: store.lastRefreshedAt == nil && store.isLoading
            ? "Loading…"
            : "No shared lanes yet."
        )
        .adeSettingsListRow()
      }
      ForEach(active) { entry in
        Button {
          ADEHaptics.light()
          laneShareEnterGuestLaneClosingSettings(entry.grantId, sync: syncService)
        } label: {
          SettingsSharingReceivedRow(entry: entry)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(running != nil)
        .adeSettingsListRow()
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
          Button(role: .destructive) {
            pendingLeave = entry
          } label: {
            Label("Leave", systemImage: "rectangle.portrait.and.arrow.right")
          }
        }
      }
      ForEach(waiting) { request in
        SettingsSharingOutgoingRow(
          request: request,
          busy: running == "withdraw:\(request.id)",
          disabled: running != nil,
          onWithdraw: { Task { await withdraw(request) } }
        )
        .adeSettingsListRow()
      }
    } header: {
      ADESettingsHeader("Shared with you")
    }
  }

  // MARK: 3. Lanes you shared

  /// The live shares this account gave, by project then lane, newest lane first.
  private var givenGroups: [SettingsSharingLaneGroup] {
    let rows = store.given.filter { $0.isLive || $0.state == "expired" }
    var order: [String] = []
    var byKey: [String: [LaneShareGivenEntry]] = [:]
    for entry in rows {
      let key = "\(entry.machineKey ?? "")\n\(entry.repoKey ?? "")\n\(entry.laneId)"
      if byKey[key] == nil { order.append(key) }
      byKey[key, default: []].append(entry)
    }
    let groups = order.compactMap { key -> SettingsSharingLaneGroup? in
      guard let entries = byKey[key], let first = entries.first else { return nil }
      return SettingsSharingLaneGroup(id: key, laneId: first.laneId, entries: entries)
    }
    return groups.sorted { ($0.projectLabel, $0.laneLabel) < ($1.projectLabel, $1.laneLabel) }
  }

  @ViewBuilder
  private var lanesYouSharedSection: some View {
    let groups = givenGroups
    Section {
      if groups.isEmpty {
        SettingsSharingEmptyRow(symbol: "link", text: "Share any lane from its menu.")
          .adeSettingsListRow()
      }
      ForEach(groups) { group in
        let copies = syncService.laneShareLiveCopies(accountMachineKey: group.machineKey, laneId: group.laneId)
        let liveMachine = copies.count == 1 ? copies.first : nil
        let sameProject = syncService.laneShareMatchesOpenProject(repoKey: group.repoKey)
        let editableMachine = sameProject ? liveMachine : nil
        Button {
          open(group, on: editableMachine)
        } label: {
          SettingsSharingLaneHeaderRow(
            group: group,
            machineName: liveMachine?.name ?? syncService.laneShareMachineName(accountMachineKey: group.machineKey) ?? copies.first?.name,
            live: !copies.isEmpty,
            ownerIsUnclear: copies.count > 1,
            sameProject: sameProject
          )
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(editableMachine == nil || running != nil)
        .adeSettingsListRow()
        ForEach(group.entries) { entry in
          LaneSharePersonRow(
            entry: entry,
            access: entry.accessTitle,
            revokePending: LaneShareStatusStore.shared.isRevokePending(entry.grantId)
          )
          .padding(.leading, 12)
          .opacity(running == "stop:\(entry.grantId)" ? 0.5 : 1)
          .adeSettingsListRow()
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if entry.isLive {
              Button(role: .destructive) {
                pendingStop = entry
              } label: {
                Label("Stop sharing", systemImage: "person.crop.circle.badge.xmark")
              }
            }
          }
        }
      }
    } header: {
      ADESettingsHeader("Lanes you shared")
    }
  }

  private func open(_ group: SettingsSharingLaneGroup, on machine: ProjectCopyMachine?) {
    guard let machine, syncService.laneShareMatchesOpenProject(repoKey: group.repoKey) else { return }
    sheetTarget = syncService.laneShareTarget(
      machine: machine,
      laneId: group.laneId,
      navigationLaneId: machine.navigationLaneId(group.laneId),
      laneName: group.laneLabel,
      isPrimary: syncService.laneShareLaneIsPrimary(laneId: group.laneId, laneName: group.laneLabel, loaded: nil)
    )
  }

  // MARK: Actions

  private func run(_ key: String, failure: String, _ work: () async throws -> Void) async {
    guard running == nil else { return }
    running = key
    defer { running = nil }
    do {
      try await work()
    } catch {
      ADEHaptics.error()
      let message = (error as? LaneShareFailure)?.message ?? laneShareGuestProblemFromError(error).message
      toast = ADEToastMessage(text: failure, kind: .failure, detail: message)
    }
  }

  private func accept(_ invite: LaneShareReceivedEntry) async {
    var accepted = false
    await run("invite:\(invite.grantId)", failure: "Couldn’t accept invite") {
      try await store.acceptInvite(grantId: invite.grantId)
      ADEHaptics.success()
      accepted = true
    }
    // Accept opens the lane at once.
    if accepted { laneShareEnterGuestLaneClosingSettings(invite.grantId, sync: syncService) }
  }

  private func decline(_ invite: LaneShareReceivedEntry) async {
    await run("invite:\(invite.grantId)", failure: "Couldn’t decline invite") {
      try await store.leaveShare(grantId: invite.grantId)
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Invite declined", kind: .info)
    }
  }

  private func approve(_ request: LaneShareRequest, role: LaneShareRole?, on machine: ProjectCopyMachine) async {
    await run("request:\(request.id)", failure: "Couldn’t respond to \(request.participantLabel)") {
      let wake = try await syncService.approveLaneShareRequest(request.id, role: role, on: machine)
      ADEHaptics.success()
      if wake != "refused" { answeredRequestIds.insert(request.id) }
      toast = laneShareDecisionToast(request, approve: true, wake: wake)
      await store.refreshAll(force: true)
    }
  }

  /// No, on the lane's computer when it is live, else through the directory.
  private func deny(_ request: LaneShareRequest, on machine: ProjectCopyMachine?) async {
    await run("request:\(request.id)", failure: "Couldn’t respond to \(request.participantLabel)") {
      if let machine {
        try await syncService.denyLaneShareRequest(request.id, on: machine)
        await store.refreshAll(force: true)
      } else {
        try await store.denyRequestFromDirectory(requestId: request.id)
      }
      ADEHaptics.success()
      answeredRequestIds.insert(request.id)
      toast = laneShareDecisionToast(request, approve: false, wake: nil)
    }
  }

  private func withdraw(_ request: LaneShareOutgoingRequest) async {
    await run("withdraw:\(request.id)", failure: "Couldn’t withdraw request") {
      try await store.withdrawRequest(requestId: request.id)
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Request withdrawn", kind: .info)
    }
  }

  private func leave(_ entry: LaneShareReceivedEntry) async {
    await run("leave:\(entry.grantId)", failure: "Couldn’t leave lane") {
      try await store.leaveShare(grantId: entry.grantId)
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Left \(entry.laneDisplayName)", kind: .info)
    }
  }

  /// Through the directory, so an offline computer's share stops too; its
  /// computer closes the guest's connection when it next checks.
  private func stopSharing(_ entry: LaneShareGivenEntry) async {
    await run("stop:\(entry.grantId)", failure: "Couldn’t stop sharing") {
      try await store.revokeGivenFromDirectory(grantId: entry.grantId)
      ADEHaptics.success()
      toast = ADEToastMessage(text: "Stopped sharing with \(StreamerMode.participant(entry.guestLabel(fallback: "guest")))", kind: .success)
    }
  }
}

// MARK: - Rows

/// One lane this account shares, across its people.
struct SettingsSharingLaneGroup: Identifiable, Equatable {
  let id: String
  let laneId: String
  let entries: [LaneShareGivenEntry]

  var laneLabel: String { entries.compactMap { nonEmptyLabel($0.laneLabel) }.first ?? "Lane" }
  var projectLabel: String { entries.compactMap { nonEmptyLabel($0.projectLabel) }.first ?? "" }
  var repoKey: String? { entries.compactMap { nonEmptyLabel($0.repoKey) }.first }
  var machineKey: String? { entries.compactMap(\.machineKey).first }
  var liveCount: Int { entries.filter(\.isLive).count }
  var hereCount: Int { entries.filter(\.isHereNow).count }

  private func nonEmptyLabel(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    return value
  }
}

/// An empty section as an invitation: a quiet glyph and one line on what to do.
private struct SettingsSharingEmptyRow: View {
  let symbol: String
  let text: String

  var body: some View {
    HStack(alignment: .center, spacing: 12) {
      Image(systemName: symbol)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 32, height: 32)
        .background(Circle().fill(ADEColor.textPrimary.opacity(0.05)))
        .accessibilityHidden(true)
      Text(text)
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
  }
}

/// A shared lane: its name, where it runs ("storefront on Mac Studio"), and on
/// the right who is here now (a breathing dot) or that its computer is offline.
private struct SettingsSharingLaneHeaderRow: View {
  let group: SettingsSharingLaneGroup
  let machineName: String?
  let live: Bool
  /// Several copies of the project on that computer can hold the lane, so
  /// nothing here says which one an edit would reach.
  var ownerIsUnclear = false
  var sameProject = true

  private var editable: Bool { live && sameProject && !ownerIsUnclear }

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: "square.stack.3d.up")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(editable ? ADEColor.accent : ADEColor.textMuted)
        .frame(width: 34, height: 34)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill((editable ? ADEColor.accent : ADEColor.textPrimary).opacity(editable ? 0.11 : 0.05)))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(laneShareDisplayLaneName(group.laneLabel))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let place {
          Text(place)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 6)
      status
      if editable {
        Image(systemName: "chevron.right")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityHint(
      editable
        ? "Opens sharing settings"
        : (!live
          ? "Computer offline. Swipe a person to stop sharing."
          : "Open \(sameProject ? "it on \(machineName ?? "its computer")" : (group.projectLabel.isEmpty ? "this project" : group.projectLabel)) to manage sharing. Swipe a person to stop sharing.")
    )
  }

  @ViewBuilder
  private var status: some View {
    if !live {
      Text("Computer offline")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
    } else if !sameProject {
      Text(group.projectLabel.isEmpty ? "Open project" : "Open \(group.projectLabel)")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
    } else if ownerIsUnclear {
      Text(machineName.map { "Open on \($0)" } ?? "Open on its computer")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
    } else if group.hereCount > 0 {
      HStack(spacing: 6) {
        LaneSharePresenceDot(size: 6)
        Text("\(group.hereCount) here")
          .font(.system(size: 12, weight: .semibold))
          .monospacedDigit()
          .foregroundStyle(ADEColor.successText)
      }
    }
  }

  /// "storefront · Mac Studio", "storefront", "Mac Studio", or nothing.
  private var place: String? {
    let project = group.projectLabel
    switch (project.isEmpty ? nil : project, machineName) {
    case let (project?, machine?): return "\(project) · \(machine)"
    case let (project?, nil): return project
    case let (nil, machine?): return machine
    default: return nil
    }
  }
}

/// "<Owner> invited you", the lane and project, the role in its hue, then
/// Decline and Accept on the right.
private struct SettingsSharingInviteRow: View {
  let entry: LaneShareReceivedEntry
  let busy: Bool
  let disabled: Bool
  let onDecline: () -> Void
  let onAccept: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      LaneShareMonogramView(name: StreamerMode.participant(entry.ownerDisplayName), seed: entry.monogramSeed, size: 34, ringed: true)
      VStack(alignment: .leading, spacing: 9) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(StreamerMode.participant(entry.ownerDisplayName)) invited you")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
            Spacer(minLength: 4)
            if let ago = laneShareShortAgo(entry.createdAt) {
              Text(ago)
                .font(.system(size: 12, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(ADEColor.textMuted)
            }
          }
          Text(settingsSharingPlace(lane: entry.laneDisplayName, project: entry.projectLabel))
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
        }
        .accessibilityElement(children: .combine)
        HStack(spacing: 8) {
          LaneShareRoleBadge(title: entry.accessTitle, emphasized: entry.role == .collaborate, showsSymbol: true)
          Spacer(minLength: 4)
          Button("Decline", action: onDecline)
            .buttonStyle(LaneShareTactileButtonStyle())
          Button(action: onAccept) {
            HStack(spacing: 6) {
              if busy { ProgressView().controlSize(.small).tint(.white) }
              Text("Accept")
            }
            .padding(.horizontal, 4)
          }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true))
          .accessibilityLabel("Accept and open \(entry.laneDisplayName)")
        }
        .disabled(disabled)
      }
    }
    .padding(.vertical, 2)
  }
}

/// "checkout-redesign · storefront", or just the lane.
private func settingsSharingPlace(lane: String, project: String?) -> String {
  guard let project = project?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty else { return lane }
  return "\(lane) · \(project)"
}

/// A lane shared with this account: the lane, who shared it, the role and Open.
private struct SettingsSharingReceivedRow: View {
  let entry: LaneShareReceivedEntry

  var body: some View {
    HStack(spacing: 12) {
      LaneShareMonogramView(name: StreamerMode.participant(entry.ownerDisplayName), seed: entry.monogramSeed, size: 34, ringed: true)
      VStack(alignment: .leading, spacing: 2) {
        Text(entry.laneDisplayName)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(fromLine)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      LaneShareRoleBadge(title: entry.accessTitle, emphasized: entry.role == .collaborate)
      Text("Open")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.accentText)
        .padding(.horizontal, 11)
        .frame(minHeight: 30)
        .background(Capsule().fill(ADEColor.accent.opacity(0.11)))
        .accessibilityHidden(true)
    }
    .accessibilityElement(children: .combine)
    .accessibilityHint("Opens the shared lane")
  }

  /// "Harris · finance-app", or "From Harris".
  private var fromLine: String {
    guard let project = entry.projectLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty else {
      return "From \(StreamerMode.participant(entry.ownerDisplayName))"
    }
    return "\(StreamerMode.participant(entry.ownerDisplayName)) · \(project)"
  }
}

/// A request this account sent, still waiting, with Withdraw.
private struct SettingsSharingOutgoingRow: View {
  let request: LaneShareOutgoingRequest
  let busy: Bool
  let disabled: Bool
  let onWithdraw: () -> Void

  var body: some View {
    HStack(spacing: 12) {
      LaneShareMonogramView(name: StreamerMode.participant(request.ownerDisplayName), seed: (request.giverLabel ?? request.id).lowercased(), size: 34, pending: true)
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(request.laneDisplayName)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if let ago = laneShareShortAgo(request.createdAt) {
            Text(ago)
              .font(.system(size: 12, weight: .medium))
              .monospacedDigit()
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        HStack(spacing: 6) {
          Image(systemName: "hourglass")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
          Text(waitingLine)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Button(action: onWithdraw) {
        if busy { ProgressView().controlSize(.small) } else { Text("Withdraw") }
      }
      .buttonStyle(LaneShareTactileButtonStyle())
      .fixedSize()
      .disabled(disabled)
      .accessibilityLabel("Withdraw your request to \(StreamerMode.participant(request.ownerDisplayName))")
    }
  }

  private var waitingLine: String {
    switch request.kind {
    case "upgrade": return "Requested \(request.wantedRole?.title ?? "more access")"
    case "wake": return "Requested wake"
    default: return "Waiting for \(StreamerMode.participant(request.ownerDisplayName))"
    }
  }
}

// MARK: - Default access

/// The role new people get, on the spring selector, and what guests see of
/// this account's setup.
private struct SettingsSharingDefaultsSection: View {
  @Binding var toast: ADEToastMessage?
  var loadingDefaults = false
  @State private var saving = false
  /// The role just picked, shown at once while the directory saves it.
  @State private var pickedRole: LaneShareRole?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var store: LaneShareGuestStore { .shared }
  private var defaults: LaneShareDefaults { store.defaultRights ?? .fallback }
  private var controlsDisabled: Bool { saving || (store.defaultRights == nil && loadingDefaults) }
  private var isLegacyComment: Bool { pickedRole == nil && defaults.rights.matchingPreset == .comment }
  private var currentRole: LaneShareRole? {
    if let pickedRole { return pickedRole }
    if defaults.rights.matchingPreset == .comment { return .feedback }
    return LaneShareRole(preset: defaults.rights.matchingPreset?.rawValue)
  }

  private var role: Binding<LaneShareRole?> {
    Binding(
      get: { currentRole },
      set: { next in
        guard let next, !controlsDisabled else { return }
        pickedRole = next
        var rights = defaults.rights.withPreset(next.preset)
        rights.limits.endsAt = nil
        save(LaneShareDefaults(preset: next.preset.rawValue, rights: rights))
      }
    )
  }

  private func privacy(_ path: WritableKeyPath<LaneShareRights.Privacy, Bool>) -> Binding<Bool> {
    Binding(
      get: { defaults.rights.privacy[keyPath: path] },
      set: { on in
        guard !controlsDisabled else { return }
        var rights = defaults.rights
        rights.privacy[keyPath: path] = on
        let preset = rights.matchingPreset?.rawValue ?? "custom"
        save(LaneShareDefaults(preset: preset, rights: rights))
      }
    )
  }

  var body: some View {
    Section {
      VStack(alignment: .leading, spacing: 10) {
        LaneShareRolePicker(selection: role, disabled: controlsDisabled, allowReselect: isLegacyComment)
        Text(
          isLegacyComment
            ? "Legacy Comment mode. Tap Feedback for drafts."
            : (currentRole?.hint ?? "Custom access. Pick a role to reset.")
        )
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .contentTransition(.opacity)
      }
      .animation(reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal, value: currentRole)
      .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
      ADESettingsToggleRow(
        title: "Hide my machines",
        hint: "Hide computer names from guests.",
        isOn: privacy(\.hideMachines),
        disabled: controlsDisabled
      )
      .adeSettingsListRow()
      ADESettingsToggleRow(
        title: "Hide my models",
        hint: "Hide model names from guests.",
        isOn: privacy(\.hideModels),
        disabled: controlsDisabled
      )
      .adeSettingsListRow()
    } header: {
      ADESettingsHeader("Default access", hint: "Default role for new shares.")
    }
  }

  private func save(_ next: LaneShareDefaults) {
    guard !saving else { return }
    saving = true
    Task {
      defer {
        saving = false
        pickedRole = nil
      }
      do {
        try await store.saveDefaultRights(next)
      } catch {
        ADEHaptics.error()
        toast = ADEToastMessage(text: "Couldn’t save default access", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
      }
    }
  }
}

// MARK: - Machines of directory rows

extension SyncService {
  /// The live copy of the open project on the account machine `accountMachineKey`,
  /// where a directory row's action (Let in, the share sheet) can run now. Nil
  /// also when several copies there can hold the lane (`laneShareLiveCopies`):
  /// a guess would change the access of another copy's lane.
  func laneShareLiveMachine(accountMachineKey: String?, laneId: String?) -> ProjectCopyMachine? {
    let copies = laneShareLiveCopies(accountMachineKey: accountMachineKey, laneId: laneId)
    return copies.count == 1 ? copies.first : nil
  }

  /// The live copies on that machine that can hold the lane: none while it is
  /// offline, one when it is known, and several when two copies list the lane
  /// or none is known to.
  func laneShareLiveCopies(accountMachineKey: String?, laneId: String?) -> [ProjectCopyMachine] {
    guard let key = accountMachineKey?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !key.isEmpty else { return [] }
    let copies = ProjectCopyMachine.everyLiveCopy(sync: self).filter { machine in
      let fleetKey = machine.machineKey ?? focusedMachineKey
      return AccountService.shared.accountMachineKey(forFleetKey: fleetKey)?.lowercased() == key
    }
    guard copies.count > 1, let laneId = nonEmptyTrimmed(laneId) else { return copies }
    let plainLaneId = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    let open = activeProject.flatMap { rosterProject(for: $0) }
    let checkouts = Dictionary(
      (focusedMachineOtherCheckouts() + remoteReposForActiveProject()).map { ($0.id, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    let listing = copies.filter { copy in
      (copy.isFocused ? open?.lanes : checkouts[copy.id]?.lanes)?.contains { $0.id == plainLaneId } == true
    }
    if !listing.isEmpty { return listing }
    // An archived lane, or one made a moment ago: its chats or a reply name it.
    let known = copies.filter { copy in
      if copy.isFocused { return open?.chats.contains { $0.laneId == plainLaneId } == true }
      guard let checkout = checkouts[copy.id] else { return false }
      return workCheckout(
        holdingLane: plainLaneId,
        in: [checkout],
        answeredBy: SyncLaneCheckouts.shared.projectId(laneId: workRemoteLaneId(machineKey: checkout.machineKey, laneId: plainLaneId))
      ) != nil
    }
    return known.isEmpty ? copies : known
  }

  /// The account machine's name, for "Open on <machine>".
  func laneShareMachineName(accountMachineKey: String?) -> String? {
    guard let key = accountMachineKey?.lowercased(), !key.isEmpty else { return nil }
    return AccountService.shared.machines.first { $0.machineKey.lowercased() == key }?.presentedName
  }

  /// Normalized `repoKey` values matching the currently open project (including
  /// `repoScopeKey`, `AccountProjectIdentity`, account project aliases, and `local:<root>`).
  func laneShareActiveProjectRepoKeys() -> Set<String> {
    guard let project = activeProject else { return [] }
    func normalize(_ key: String) -> String {
      key.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        .replacingOccurrences(of: "\\", with: "/")
        .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }
    var keys: Set<String> = []
    if let scopeKey = project.repoScopeKey, !scopeKey.isEmpty {
      keys.insert(normalize(scopeKey))
    }
    if let identityKey = AccountProjectIdentity(folder: project)?.repoKey {
      keys.insert(normalize(identityKey))
    }
    if let account = accountProjectForActiveProject() {
      keys.insert(normalize(account.repoKey))
      for alias in account.aliases { keys.insert(normalize(alias)) }
    } else if let firstKey = keys.first,
              let account = AccountProjectStore.shared.liveProjects.first(where: {
                normalize($0.repoKey) == firstKey || $0.aliases.contains { normalize($0) == firstKey }
              }) {
      keys.insert(normalize(account.repoKey))
      for alias in account.aliases { keys.insert(normalize(alias)) }
    }
    if let root = activeProjectRootPath, !root.isEmpty {
      keys.insert(normalize("local:\(root)"))
    }
    return keys
  }

  /// True when a directory row's `repoKey` matches the currently open project.
  func laneShareMatchesOpenProject(repoKey: String?) -> Bool {
    guard activeProject != nil else { return false }
    guard let raw = repoKey?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return true
    }
    let normalized = raw
      .lowercased()
      .replacingOccurrences(of: "\\", with: "/")
      .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    return laneShareActiveProjectRepoKeys().contains(normalized)
  }
}

#if DEBUG
#Preview("Sharing") {
  NavigationStack {
    SettingsSharingPage(syncService: SyncMenuSafePublisher.shared.service)
  }
}
#endif
