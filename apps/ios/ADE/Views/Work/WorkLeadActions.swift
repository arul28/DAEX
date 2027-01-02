import SwiftUI
import UIKit

/// Whether a chat with `toolType` can be promoted to or managed as a Lead.
/// T3 Chat sessions and archived legacy Cursor chats are read-only and cannot run DAEX Leads.
func workCanBeLead(toolType: String?) -> Bool {
  toolType != "t3-chat" && toolType != "cursor"
}

// What a Lead can be asked to do, once for every place that asks: the Work
// list, its Leads shelf, the open chat and the chat's settings.

// MARK: - Calls

extension SyncService {
  /// Makes a chat a Lead. It keeps its default look only until the machine has
  /// drawn one that fits the chat.
  func promoteToLead(sessionId: String, title: String?, at place: SyncPlace? = nil) async throws {
    let draws = supportsLeadAvatarGeneration(sessionId: sessionId)
    try await setSessionLead(
      sessionId: sessionId,
      lead: createDefaultLeadConfig(
        seed: leadAvatarSeed(title: title, sessionId: sessionId),
        generating: draws
      ),
      generateAvatar: draws,
      at: place
    )
  }

  /// Whether the Lead's own computer can make it a scout. DAEX Cloud computers can't.
  func canSaveLeadAsScout(sessionId: String) -> Bool {
    let machineKey = remoteChatMachineKey(sessionId: sessionId)
    return !isCloudFleetKey(machineKey ?? workspaceMachineKey) && supportsBotAdopt(machineKey: machineKey)
  }

  /// This chat's Lead in a fleet snapshot, from the chat's own copy when the
  /// phone knows which one that is.
  func fleetLeadSnapshot(sessionId: String, machines: [MachineFleet.Machine]) -> WorkRemoteRosterLeadSnapshot {
    let copy = remoteMachineChat(sessionId: sessionId)
    let scope = chatCommandScope(for: sessionId)
    // Another project on the workspace owner: no other computer has its row.
    if copy == nil, scope.projectId != nil || scope.rootPath != nil { return .unlisted }
    // Owned by the open project on this phone: never let a copied `.ade`
    // folder on another connected machine overwrite or demote it.
    if copy == nil, hasOpenProjectSessionRow(sessionId: sessionId) { return .unlisted }
    return workFleetRemoteRosterLeadSnapshot(
      sessionId: sessionId,
      workspaceMachineKey: workspaceMachineKey,
      machines: machines,
      copy: copy.flatMap { mayHaveMovedToAnotherCloudComputer($0) ? nil : $0 }
    )
  }

  /// Collects every known session across `additional`, the workspace owner's
  /// hub roster, and connected/resting fleet machines so Lead delete planning
  /// outside `WorkRootScreen` (Hub, notifications, deep links) never misses
  /// cross-machine or DAEX Cloud threads.
  ///
  /// A folder copied with its `.ade` has threads with the same ids, and the
  /// first row of an id wins: the rows of the Lead's own copy come first, and
  /// each row says which copy it is of, so the delete never takes the threads
  /// of another copy. A resting DAEX Cloud computer's saved copies stay last: a
  /// thread that moved to a new computer has its live row there.
  func leadDeleteCandidateSessions(
    of lead: TerminalSessionSummary,
    additional: [TerminalSessionSummary]
  ) -> [TerminalSessionSummary] {
    var result: [TerminalSessionSummary] = []
    var seen = Set<String>()

    func append(projects: [RemoteRosterProject], machineKey: String?) {
      for project in projects {
        let isPlainActive = machineKey == workspaceMachineKey
          && isActiveProject(id: project.projectId, rootPath: project.rootPath)
        let laneNameById = Dictionary(project.lanes.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        for chat in project.chats where seen.insert(chat.id).inserted {
          let laneName = laneNameById[chat.laneId] ?? ""
          var row = chat.asTerminalSessionSummary(laneName: laneName)
          if !isPlainActive, let machineKey, !machineKey.isEmpty {
            row.laneId = workRemoteLaneId(
              machineKey: machineKey,
              laneId: chat.laneId,
              checkoutProjectId: project.projectId
            )
            row.checkoutProjectId = project.projectId
          }
          result.append(row)
        }
      }
    }

    let others = ((machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? []))
      .filter { $0.machineKey != workspaceMachineKey }
    if let home = leadHomeOutsideOpenProject(lead) {
      let projects = home.machineKey == workspaceMachineKey
        ? rosterProjectsIncludingOlderChats
        : others.first { $0.machineKey == home.machineKey && !$0.usesSavedProjects }?.projects ?? []
      append(projects: projects.filter { $0.projectId == home.projectId }, machineKey: home.machineKey)
    } else if !isWorkRemoteLaneId(lead.laneId) {
      // `additional` can list another copy's thread under an id of the Lead's own.
      for row in additional where !isWorkRemoteLaneId(row.laneId) && seen.insert(row.id).inserted { result.append(row) }
      append(
        projects: rosterProjectsIncludingOlderChats.filter { isActiveProject(id: $0.projectId, rootPath: $0.rootPath) },
        machineKey: workspaceMachineKey
      )
    }
    for row in additional where seen.insert(row.id).inserted { result.append(row) }
    append(projects: rosterProjectsIncludingOlderChats, machineKey: workspaceMachineKey)
    for machine in others { append(projects: machine.projects, machineKey: machine.machineKey) }
    return result
  }

  /// The copy a Lead is in; nil for one of the open project.
  private func leadHomeOutsideOpenProject(_ lead: TerminalSessionSummary) -> (machineKey: String?, projectId: String)? {
    let owner = leadOwner(of: lead.id)
    if !owner.keepsPhoneRow { return (owner.machineKey, owner.projectId) }
    // The phone's own row with the same id is not this Lead's when its lane is
    // in another copy.
    guard isWorkRemoteLaneId(lead.laneId) || localSession(id: lead.id) == nil,
          let location = leadThreadLocation(lead),
          location.machineKey != workspaceMachineKey
            || !isActiveProject(id: location.projectId, rootPath: location.rootPath)
    else { return nil }
    return (location.machineKey, location.projectId)
  }

  /// The copy a row is in. A DAEX Cloud computer has one copy, which its saved
  /// rows can name by the repository, so its project never tells two apart.
  private func sessionCopy(of session: TerminalSessionSummary) -> WorkSessionCopy {
    if let saved = cloudSessionCopyRef(rowId: session.id) {
      let machineKey = cloudFleetKey(accountMachineKey: saved.machineKey)
      return WorkSessionCopy(machineKey: machineKey, isOpenProject: machineKey == workspaceMachineKey)
    }
    var copy = workSessionCopy(session, workspaceMachineKey: workspaceMachineKey)
    guard !copy.isOpenProject else { return copy }
    if isCloudFleetKey(copy.machineKey) {
      copy.projectId = nil
    } else if copy.projectId == nil, let route = remoteMachineChat(sessionId: session.id), route.machineKey == copy.machineKey {
      copy.projectId = route.projectId
    }
    return copy
  }

  /// The copy a Lead's threads are looked for in.
  private func leadCopy(_ lead: TerminalSessionSummary) -> WorkSessionCopy {
    guard let home = leadHomeOutsideOpenProject(lead) else { return sessionCopy(of: lead) }
    return WorkSessionCopy(
      machineKey: home.machineKey,
      isOpenProject: false,
      projectId: isCloudFleetKey(home.machineKey) ? nil : home.projectId
    )
  }

  /// Whether `remote:<deviceId>:<chat id>` is the chat of `copy`, by the rule of
  /// the Work list (`WorkSessionParents.chat`): the computer it names is that
  /// copy's, and no other project there has a chat with its id. A computer that
  /// this phone does not know is never the one.
  private func remoteParentIs(_ deviceId: String, chatId: String, copy: WorkSessionCopy) -> Bool {
    guard copy.machineKey == HiddenMachineStore.fleetKey(deviceId: deviceId) else { return false }
    let projects = copy.machineKey == workspaceMachineKey
      ? rosterProjectsIncludingOlderChats
      : copy.machineKey.flatMap { machineFleet?.machine(for: $0) }?.projects ?? []
    return projects.filter { project in project.chats.contains { $0.id == chatId } }.count < 2
  }

  func leadThreadLocation(_ thread: TerminalSessionSummary) -> SyncFleetChatLocation? {
    let lane = workParseRemoteLaneId(thread.laneId)
    return fleetChatLocation(
      sessionId: thread.id,
      preferredMachineKey: lane?.machineKey,
      preferredProjectId: isCloudFleetKey(lane?.machineKey) ? nil : sessionCopy(of: thread).projectId
    )
  }

  /// The threads a Lead's delete is about. Nil for a chat that is no Lead.
  /// `listedCount` is the host's count of settled threads, which the compact
  /// list leaves out. `place` is where the Lead was when the menu opened.
  func leadDeletePlan(
    for lead: TerminalSessionSummary,
    at place: SyncPlace,
    sessions: [TerminalSessionSummary],
    chatSummaries: [String: AgentChatSessionSummary],
    listedCount: Int
  ) -> WorkLeadDeletePlan? {
    guard lead.isLead else { return nil }
    let copy = leadCopy(lead)
    let threads = workLeadThreads(
      leadId: lead.id,
      leadCopy: copy,
      sessions: sessions,
      chatSummaries: chatSummaries,
      copyOf: sessionCopy(of:),
      remoteParentIs: { remoteParentIs($0, chatId: $1, copy: $2) }
    )
    let count = max(threads.count, listedCount)
    let deletedThreadIds = Set(threads.compactMap { cloudSessionRest(for: $0) == .deleted ? $0.id : nil })
    let leadRest = cloudSessionRest(for: lead)
    return WorkLeadDeletePlan(
      lead: lead,
      place: place,
      threads: threads,
      threadPlaces: Dictionary(threads.map { ($0.id, self.place(ofRow: $0)) }, uniquingKeysWith: { first, _ in first }),
      threadCount: count,
      leadComputerGone: leadRest == .deleted,
      leadComputerAsleep: leadRest == .asleep,
      deletedThreadIds: deletedThreadIds
    )
  }

  /// Lets a thread go from its Lead, so that the Lead's delete leaves it alone.
  /// A CLI thread takes no such change: `keepSubagents` keeps it. A thread on
  /// another resting DAEX Cloud computer stays as it is, with no wake.
  func releaseLeadThread(_ thread: TerminalSessionSummary, of plan: WorkLeadDeletePlan, at place: SyncPlace) async throws {
    guard isChatSession(thread) else { return }
    if let rest = cloudSessionRest(for: thread) {
      guard rest == .asleep, place.isSame(as: plan.place) else { return }
      try await wakeCloudComputerForChat(sessionId: plan.lead.id)
    }
    try await withLeadThreadRoute(thread) {
      _ = try commandTarget(ofSession: thread.id, at: place)
      _ = try await updateChatSession(sessionId: thread.id, spawnKind: AgentChatSpawnKind.peer.wireValue)
    }
  }

  /// `permanent`: the sheet said that this saved copy is the last one, because
  /// its own computer is gone. Never for a live or a sleeping computer.
  func deleteLeadThread(_ thread: TerminalSessionSummary, at place: SyncPlace, permanent: Bool) async throws {
    try await withLeadThreadRoute(thread) {
      if isChatSession(thread) {
        try await deleteChatSession(sessionId: thread.id, at: place, permanent: permanent)
      } else {
        try await deleteWorkSession(sessionId: thread.id, at: place, permanent: permanent)
      }
    }
  }

  /// Deletes the Lead's chat and nothing else. On a deleted computer only saved
  /// copies are left, and they go with it. On a sleeping computer with no kept
  /// children on that computer (`allowAtRest`), deletes at rest without waking it.
  func deleteLeadChat(
    _ plan: WorkLeadDeletePlan,
    allowAtRest: Bool = false,
    beforeRetry: (@MainActor () async throws -> ChatDeleteRetryPreflight)? = nil
  ) async throws {
    try await withLeadThreadRoute(plan.lead) {
      try await deleteChatSession(
        sessionId: plan.lead.id,
        at: plan.place,
        permanent: plan.leadComputerGone,
        keepSubagents: !plan.leadComputerGone,
        allowAtRest: allowAtRest,
        queueWhenOffline: false,
        beforeRetry: beforeRetry
      )
    }
  }

  private func withLeadThreadRoute(_ thread: TerminalSessionSummary, _ run: () async throws -> Void) async throws {
    let added = registerTemporaryLeadThreadRouteIfNeeded(thread)
    defer { if added { clearCrossProjectChatScope(sessionId: thread.id) } }
    try await run()
  }

  /// Ensures a cross-machine or foreign-project thread discovered outside
  /// `WorkRootScreen` (Hub, notifications, deep links) routes to its owning
  /// computer/project for the duration of a single release/delete call.
  private func registerTemporaryLeadThreadRouteIfNeeded(_ thread: TerminalSessionSummary) -> Bool {
    guard remoteMachineChat(sessionId: thread.id) == nil,
          chatCommandScope(for: thread.id).projectId == nil,
          // A row of another copy is not the phone's own row with the same id.
          localSession(id: thread.id) == nil || isWorkRemoteLaneId(thread.laneId),
          let location = leadThreadLocation(thread)
    else { return false }
    if location.machineKey == workspaceMachineKey,
       isActiveProject(id: location.projectId, rootPath: location.rootPath) {
      return false
    }
    setRemoteMachineChatScope(
      sessionId: thread.id,
      machineKey: location.machineKey,
      projectId: location.projectId,
      projectRootPath: location.rootPath
    )
    return true
  }
}

// MARK: - Delete

/// What a Lead's delete is about, as the phone knew it when the person asked.
struct WorkLeadDeletePlan: Identifiable, Equatable {
  let lead: TerminalSessionSummary
  /// Where the Lead and each thread were when the sheet opened.
  let place: SyncPlace
  let threads: [TerminalSessionSummary]
  let threadPlaces: [String: SyncPlace]
  /// With the settled threads that the compact list leaves out.
  let threadCount: Int
  /// The Lead's own DAEX Cloud computer is gone: only saved copies are left,
  /// and they go with the Lead.
  var leadComputerGone: Bool = false
  /// The Lead's own DAEX Cloud computer sleeps.
  var leadComputerAsleep: Bool = false
  /// Threads whose own DAEX Cloud computer is gone: these saved copies are the last ones.
  var deletedThreadIds: Set<String> = []

  var id: String { lead.id }
}

// MARK: - Sheets and questions

/// Everything a Lead's actions put on screen, for the Work list and the open chat.
struct WorkLeadPresentations: ViewModifier {
  private var syncService: SyncService { SyncMenuSafePublisher.shared.service }
  @Binding var customizing: WorkSessionTarget?
  @Binding var savingAsScout: WorkSessionTarget?
  @Binding var deleting: WorkLeadDeletePlan?
  @Binding var errorMessage: String?
  let onChanged: @MainActor (_ sessionId: String) async -> Void
  /// The Lead is gone. The sheet may be hidden by then.
  let onDeleted: @MainActor (WorkLeadDeletePlan) async -> Void
  let onMadeScout: () -> Void

  func body(content: Content) -> some View {
    content
      .sheet(item: $customizing) { lead in
        WorkLeadCustomizeSheet(target: lead) {
          await onChanged(lead.id)
        }
      }
      .sheet(item: $savingAsScout) { lead in
        MakeScoutFromChatSheet(
          store: BotsStore.shared,
          sessionId: lead.id,
          chatTitle: lead.session.title,
          machineKey: lead.place.machineKey == syncService.workspaceMachineKey ? nil : lead.place.machineKey,
          machineName: syncService.machineName(of: lead.place),
          place: lead.place,
          onMade: { _ in onMadeScout() }
        )
      }
      .sheet(item: $deleting) { plan in
        WorkLeadDeleteSheet(plan: plan, onDeleted: onDeleted)
      }
      .alert(
        "Couldn’t change this Lead",
        isPresented: Binding(get: { errorMessage != nil }, set: { if !$0 { errorMessage = nil } })
      ) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(errorMessage ?? "")
      }
  }
}

// MARK: - Promotion card

struct WorkLeadPromotionOffer: Equatable {
  let title: String?
  let threadCount: Int
}

/// The round fluffy blob on the card, in the color this chat's Lead would get.
/// Desktop: `promotionPreviewAvatar` in `LeadPromotionCard.tsx`.
private func workLeadPromotionPreview(seed: String) -> SessionLeadConfig {
  let color = defaultLeadColorPreset(seed: seed)
  // Violet, indigo and cocoa sink into the night sky; coral stands out on it.
  let lostOnSky = ["violet", "indigo", "cocoa"].contains(color.id)
  return createDefaultLeadConfig(
    seed: seed,
    promotedAt: "", // Never saved; a fixed value keeps the avatar equal between renders.
    color: lostOnSky ? "#ff5470" : nil,
    material: .fluffy,
    definition: lookupLeadCatalogItem("pebble")?.spec
  )
}

/// Offers a chat that already runs several threads to become a Lead. Mirrors
/// desktop `LeadPromotionCard`; "Not now" is kept per chat on this phone.
struct WorkLeadPromotionCard: View {
  /// Desktop's `LEAD_PROMOTION_MANAGED_THRESHOLD`.
  static let threadThreshold = 3

  let sessionId: String
  let offer: WorkLeadPromotionOffer
  let enabled: Bool
  let onMakeLead: @MainActor () async -> Void

  @SavedSetting private var dismissed: Bool
  @State private var promoting = false

  init(sessionId: String, offer: WorkLeadPromotionOffer, enabled: Bool, onMakeLead: @escaping @MainActor () async -> Void) {
    self.sessionId = sessionId
    self.offer = offer
    self.enabled = enabled
    self.onMakeLead = onMakeLead
    _dismissed = SavedSetting(wrappedValue: false, "ade.lead.promotionDismissed.v1:\(sessionId)")
  }

  private var threads: String {
    "\(offer.threadCount) \(offer.threadCount == 1 ? "chat" : "chats")"
  }

  var body: some View {
    if !dismissed {
      HStack(alignment: .top, spacing: 12) {
        LeadAvatarView(
          lead: workLeadPromotionPreview(seed: leadAvatarSeed(title: offer.title, sessionId: sessionId)),
          appearance: promoting ? .working : LeadAvatarAppearance(state: .idle, mood: .happy),
          size: 48
        )
        VStack(alignment: .leading, spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Manage these \(threads) as a Lead")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.white)
            Text("Built for longer tasks spanning multiple agents and chats.")
              .font(.caption)
              .foregroundStyle(.white.opacity(0.84))
          }
          .fixedSize(horizontal: false, vertical: true)
          // Clear of the close button.
          .padding(.trailing, 24)
          LaneChipFlowLayout(spacing: 12, lineSpacing: 4) {
            perk("Groups \(threads)", symbol: "square.stack.3d.up")
            perk("Tracks progress in one place", symbol: "location.north.circle")
            perk("Pings only when needed", symbol: "bell")
          }
          makeLeadButton
        }
        Spacer(minLength: 0)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      // The sky darkens only at its top; the perks sit lower, over bright clouds.
      .background(
        LinearGradient(
          colors: [settingsProviderHexColor(0x130E36).opacity(0.62), settingsProviderHexColor(0x130E36).opacity(0.3)],
          startPoint: .leading,
          endPoint: .trailing
        ),
        in: RoundedRectangle(cornerRadius: WorkPromptCard.cornerRadius, style: .continuous)
      )
      .workSkyCard(padding: 0, glow: nil)
      .overlay(alignment: .topTrailing) {
        TextingCloseButton(label: "Not now") {
          withAnimation(.snappy) { dismissed = true }
        }
        .disabled(promoting)
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("Work.Chat.LeadPromotionCard")
    }
  }

  private var makeLeadButton: some View {
    Button {
      ADEHaptics.light()
      promoting = true
      Task {
        await onMakeLead()
        promoting = false
      }
    } label: {
      Text(promoting ? "Making Lead…" : "Make Lead")
        .font(.footnote.weight(.semibold))
        .foregroundStyle(WorkSkyCard.ink)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.white.opacity(enabled && !promoting ? 1 : 0.7), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        // A full-height target around the slimmer button.
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(!enabled || promoting)
    .padding(.vertical, -5)
  }

  private func perk(_ text: String, symbol: String) -> some View {
    HStack(spacing: 4) {
      Image(systemName: symbol)
        .foregroundStyle(settingsProviderHexColor(0xFFD0A1))
        .accessibilityHidden(true)
      Text(text)
        .foregroundStyle(.white.opacity(0.92))
    }
    .font(.caption2.weight(.medium))
  }
}
