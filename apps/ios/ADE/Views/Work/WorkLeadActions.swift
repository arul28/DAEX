import SwiftUI
import UIKit

/// Whether a chat with `toolType` can be promoted to or managed as a Lead.
/// T3 Chat sessions are hosted externally and cannot run DAEX Leads.
func workCanBeLead(toolType: String?) -> Bool {
  toolType != "t3-chat"
}

// What a Lead can be asked to do, once for every place that asks: the Work
// list, its Leads shelf, the open chat and the chat's settings.

// MARK: - Calls

extension SyncService {
  /// Makes a chat a Lead. It keeps its default look only until the machine has
  /// drawn one that fits the chat.
  func promoteToLead(sessionId: String, title: String?) async throws {
    let draws = supportsLeadAvatarGeneration(sessionId: sessionId)
    try await setSessionLead(
      sessionId: sessionId,
      lead: createDefaultLeadConfig(
        seed: leadAvatarSeed(title: title, sessionId: sessionId),
        generating: draws
      ),
      generateAvatar: draws
    )
  }

  /// Whether the Lead's own computer can make it a scout. DAEX Cloud computers can't.
  func canSaveLeadAsScout(sessionId: String) -> Bool {
    let machineKey = remoteChatMachineKey(sessionId: sessionId)
    return !isCloudFleetKey(machineKey ?? focusedMachineKey) && supportsBotAdopt(machineKey: machineKey)
  }

  /// This chat's Lead in a fleet snapshot, from the chat's own copy when the
  /// phone knows which one that is.
  func fleetLeadSnapshot(sessionId: String, machines: [MachineFleet.Machine]) -> WorkRemoteRosterLeadSnapshot {
    let copy = remoteMachineChat(sessionId: sessionId)
    let scope = chatCommandScope(for: sessionId)
    // Another project on the focused computer: no other computer has its row.
    if copy == nil, scope.projectId != nil || scope.rootPath != nil { return .unlisted }
    // Owned by the open project on this phone: never let a copied `.ade`
    // folder on another connected machine overwrite or demote it.
    if copy == nil, hasOpenProjectSessionRow(sessionId: sessionId) { return .unlisted }
    return workFleetRemoteRosterLeadSnapshot(
      sessionId: sessionId,
      focusedMachineKey: focusedMachineKey,
      machines: machines,
      copy: copy.flatMap { mayHaveMovedToAnotherCloudComputer($0) ? nil : $0 }
    )
  }

  /// Collects every known session across `additional`, the focused machine's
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
        let isPlainActive = machineKey == focusedMachineKey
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
      .filter { $0.machineKey != focusedMachineKey }
    if let home = leadHomeOutsideOpenProject(lead) {
      let projects = home.machineKey == focusedMachineKey
        ? rosterProjectsIncludingOlderChats
        : others.first { $0.machineKey == home.machineKey && !$0.usesSavedProjects }?.projects ?? []
      append(projects: projects.filter { $0.projectId == home.projectId }, machineKey: home.machineKey)
    } else if !isWorkRemoteLaneId(lead.laneId) {
      // `additional` can list another copy's thread under an id of the Lead's own.
      for row in additional where !isWorkRemoteLaneId(row.laneId) && seen.insert(row.id).inserted { result.append(row) }
      append(
        projects: rosterProjectsIncludingOlderChats.filter { isActiveProject(id: $0.projectId, rootPath: $0.rootPath) },
        machineKey: focusedMachineKey
      )
    }
    for row in additional where seen.insert(row.id).inserted { result.append(row) }
    append(projects: rosterProjectsIncludingOlderChats, machineKey: focusedMachineKey)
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
          location.machineKey != focusedMachineKey
            || !isActiveProject(id: location.projectId, rootPath: location.rootPath)
    else { return nil }
    return (location.machineKey, location.projectId)
  }

  /// The copy a row is in. A DAEX Cloud computer has one copy, which its saved
  /// rows can name by the repository, so its project never tells two apart.
  private func sessionCopy(of session: TerminalSessionSummary) -> WorkSessionCopy {
    if let saved = cloudSessionCopyRef(rowId: session.id) {
      let machineKey = cloudFleetKey(accountMachineKey: saved.machineKey)
      return WorkSessionCopy(machineKey: machineKey, isOpenProject: machineKey == focusedMachineKey)
    }
    var copy = workSessionCopy(session, focusedMachineKey: focusedMachineKey)
    guard !copy.isOpenProject else { return copy }
    if isCloudFleetKey(copy.machineKey) {
      copy.projectId = nil
    } else if copy.projectId == nil, let route = remoteMachineChat(sessionId: session.id), route.machineKey == copy.machineKey {
      copy.projectId = route.projectId
    }
    return copy
  }

  /// The copy a Lead's own delete goes to.
  private func leadCopy(_ lead: TerminalSessionSummary) -> WorkSessionCopy {
    guard let home = leadHomeOutsideOpenProject(lead) else { return sessionCopy(of: lead) }
    return WorkSessionCopy(
      machineKey: home.machineKey,
      isOpenProject: false,
      projectId: isCloudFleetKey(home.machineKey) ? nil : home.projectId
    )
  }

  /// Whether `remote:<deviceId>:<lead id>` is this Lead: its machine, and no
  /// other project there has a chat with its id. An id two of them share cannot
  /// say which one it means.
  private func remoteParentIsLead(_ deviceId: String, leadId: String, copy: WorkSessionCopy) -> Bool {
    let named = HiddenMachineStore.fleetKey(deviceId: deviceId)
    if named != copy.machineKey, named == focusedMachineKey || machineFleet?.machine(for: named) != nil { return false }
    let projects = copy.machineKey == focusedMachineKey
      ? rosterProjectsIncludingOlderChats
      : copy.machineKey.flatMap { machineFleet?.machine(for: $0) }?.projects ?? []
    return projects.filter { project in project.chats.contains { $0.id == leadId } }.count < 2
  }

  private func leadThreadLocation(_ thread: TerminalSessionSummary) -> SyncFleetChatLocation? {
    let lane = workParseRemoteLaneId(thread.laneId)
    return fleetChatLocation(
      sessionId: thread.id,
      preferredMachineKey: lane?.machineKey,
      preferredProjectId: isCloudFleetKey(lane?.machineKey) ? nil : sessionCopy(of: thread).projectId
    )
  }

  /// Throws unless a call that names only `session`'s id goes to `copy`: a
  /// chat with this id can be open in another copy of the project, and a row of
  /// a copy with no route would go to the open project.
  private func requireLeadThreadRoute(_ session: TerminalSessionSummary, to copy: WorkSessionCopy) throws {
    guard cloudSessionCopyRef(rowId: session.id) == nil else { return }
    let owner = leadOwner(of: session.id)
    guard owner.keepsPhoneRow == copy.isOpenProject,
          owner.machineKey != copy.machineKey || copy.projectId == nil || owner.projectId == copy.projectId
    else {
      throw NSError(domain: "ADE", code: 51, userInfo: [
        NSLocalizedDescriptionKey: "It is in another copy of this project. Open that copy, then try again.",
      ])
    }
  }

  /// The threads a Lead's delete is about, or nil when it manages none.
  /// `listedCount` is the Lead's mark, which also counts settled threads the
  /// list leaves out.
  func leadDeletePlan(
    for lead: TerminalSessionSummary,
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
      remoteParentIsLead: { remoteParentIsLead($0, leadId: lead.id, copy: copy) }
    )
    let count = max(threads.count, listedCount)
    guard count > 0 else { return nil }
    let cloudKeys = threads.compactMap { thread -> String? in
      let key = workParseRemoteLaneId(thread.laneId)?.machineKey
        ?? remoteChatMachineKey(sessionId: thread.id)
        ?? focusedMachineKey
      return isCloudFleetKey(key) ? key : nil
    }
    let deletedThreadIds = Set(threads.compactMap { cloudSessionRest(for: $0) == .deleted ? $0.id : nil })
    let borrowedByLead = cloudBorrowedInstances(deletingChats: [lead.id], keepsSubagents: true)
    let ownIds = Set(borrowedByLead.map(\.id))
    let borrowedByAll = cloudBorrowedInstances(deletingChats: Set(threads.map(\.id) + [lead.id]))
    let leadRest = cloudSessionRest(for: lead)
    return WorkLeadDeletePlan(
      lead: lead,
      threads: threads,
      threadCount: count,
      cloudCount: Set(cloudKeys).count,
      leadComputerGone: leadRest == .deleted,
      leadComputerAsleep: leadRest == .asleep,
      deletedThreadIds: deletedThreadIds,
      borrowedByLead: borrowedByLead,
      borrowedByThreads: borrowedByAll.filter { !ownIds.contains($0.id) }
    )
  }

  /// Deletes a Lead as the person chose. A thread that can't be released or
  /// deleted stops it with the Lead still there, so no thread is lost with it.
  func deleteLead(_ plan: WorkLeadDeletePlan, keepsThreads: Bool) async throws {
    if keepsThreads && plan.leadComputerGone {
      throw NSError(domain: "ADE", code: 50, userInfo: [
        NSLocalizedDescriptionKey: "Its \(Brand.cloudName) computer is gone, so its threads can’t be kept separately.",
      ])
    }
    let copy = leadCopy(plan.lead)
    let addedTemporaryLeadRoute = registerTemporaryLeadThreadRouteIfNeeded(plan.lead)
    defer {
      if addedTemporaryLeadRoute {
        clearCrossProjectChatScope(sessionId: plan.lead.id)
      }
    }
    try requireLeadThreadRoute(plan.lead, to: copy)
    if keepsThreads && cloudSessionRest(for: plan.lead) == .asleep {
      try await wakeCloudComputerForChat(sessionId: plan.lead.id)
    }
    for thread in plan.threads {
      let isChat = isChatSession(thread)
      let addedTemporaryRoute = registerTemporaryLeadThreadRouteIfNeeded(thread)
      defer {
        if addedTemporaryRoute {
          clearCrossProjectChatScope(sessionId: thread.id)
        }
      }
      do {
        if keepsThreads {
          // CLI threads don't take `updateChatSession`; `keepSubagents: true`
          // on `chat.delete` keeps them from cascading with the Lead. Threads
          // on OTHER resting Cloud computers (asleep or deleted) stay as they
          // are without waking them and burning credits (matches desktop
          // `DeleteLeadDialog.tsx`).
          guard isChat, cloudSessionRest(for: thread) == nil else { continue }
          try requireLeadThreadRoute(thread, to: sessionCopy(of: thread))
          _ = try await updateChatSession(sessionId: thread.id, spawnKind: AgentChatSpawnKind.peer.wireValue)
        } else {
          // Only pass `permanent: true` for saved copies whose own deleted Cloud
          // computer was called out in the warning dialog — never for live or
          // sleeping computers, even when the Lead's own computer is gone.
          let isPermanent = plan.permanentlyDeletesThread(thread.id)
          try requireLeadThreadRoute(thread, to: sessionCopy(of: thread))
          if isChat {
            try await deleteChatSession(sessionId: thread.id, permanent: isPermanent)
          } else {
            try await deleteWorkSession(sessionId: thread.id, permanent: isPermanent)
          }
        }
      } catch {
        let name = thread.title.trimmingCharacters(in: .whitespacesAndNewlines)
        throw NSError(domain: "ADE", code: 50, userInfo: [
          NSLocalizedDescriptionKey:
            "Couldn’t \(keepsThreads ? "release" : "delete") “\(name.isEmpty ? "Untitled" : name)”, so the Lead is still here. \(error.localizedDescription)",
          NSUnderlyingErrorKey: error,
        ])
      }
    }
    try await deleteChatSession(
      sessionId: plan.lead.id,
      permanent: plan.leadComputerGone,
      keepSubagents: keepsThreads
    )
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
    if location.machineKey == focusedMachineKey,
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

/// A Lead waiting on the person's answer about its threads.
struct WorkLeadDeletePlan: Identifiable, Equatable {
  let lead: TerminalSessionSummary
  let threads: [TerminalSessionSummary]
  let threadCount: Int
  /// The DAEX Cloud computers its threads run on.
  let cloudCount: Int
  /// True when the Lead's own DAEX Cloud computer is gone (saved copies only):
  /// server deletion cascades to all saved threads and cannot be undone.
  var leadComputerGone: Bool = false
  /// True when the Lead's own DAEX Cloud computer is asleep: choosing "Delete
  /// Lead, keep threads" wakes that computer so its threads can be preserved.
  var leadComputerAsleep: Bool = false
  /// Managed threads whose own DAEX Cloud computer is already deleted (saved
  /// copies only): deleting threads permanently destroys these copies.
  var deletedThreadIds: Set<String> = []
  /// The DAEX Cloud computers it borrowed itself: they go either way.
  var borrowedByLead: [CloudServerInstance] = []
  /// Those its threads borrowed: they go only with the threads.
  var borrowedByThreads: [CloudServerInstance] = []

  var deletedThreadCount: Int { deletedThreadIds.count }

  /// Whether deleting `threadId` permanently destroys a saved copy from a
  /// deleted DAEX Cloud computer. Strictly per-thread so a deleted Lead
  /// computer never passes `permanent: true` to threads on other Cloud computers.
  func permanentlyDeletesThread(_ threadId: String) -> Bool {
    deletedThreadIds.contains(threadId)
  }

  var id: String { lead.id }

  var message: String {
    if leadComputerGone {
      let base = "Its \(Brand.cloudName) computer is gone, so deleting this Lead permanently deletes its saved copies and \(threadCount) thread\(threadCount == 1 ? "" : "s"). This can’t be undone."
      return cloudPrependingBorrowedDelete(borrowedByLead + borrowedByThreads, subject: .chats, to: base)
    }
    var line = "This Lead manages \(threadCount) thread\(threadCount == 1 ? "" : "s")"
    if cloudCount > 0 {
      line += " (including \(cloudCount) Cloud computer\(cloudCount == 1 ? "" : "s"))"
    }
    let borrowed = cloudBorrowedLeadDeleteSentence(lead: borrowedByLead, threads: borrowedByThreads)
    let savedNote: String? = deletedThreadCount > 0
      ? (deletedThreadCount == 1
        ? "1 thread is a saved copy from a deleted \(Brand.cloudName) computer — deleting threads permanently deletes that saved copy and can’t be undone."
        : "\(deletedThreadCount) threads are saved copies from deleted \(Brand.cloudName) computers — deleting threads permanently deletes those saved copies and can’t be undone.")
      : nil
    let stayComputers: String
    switch (borrowed != nil, savedNote != nil) {
    case (false, false): stayComputers = "computers"
    case (false, true): stayComputers = "live computers"
    case (true, false): stayComputers = "their own computers"
    case (true, true): stayComputers = "their own live computers"
    }
    let asleepNote: String? = leadComputerAsleep
      ? "Keeping threads will wake this Lead’s sleeping \(Brand.cloudName) computer."
      : nil
    let parts = [borrowed, "\(line).", savedNote, "Lanes and \(stayComputers) stay either way.", asleepNote].compactMap { $0 }
    return parts.joined(separator: " ")
  }
}

// MARK: - Sheets and questions

/// Everything a Lead's actions put on screen, for the Work list and the open chat.
struct WorkLeadPresentations: ViewModifier {
  private var syncService: SyncService { SyncMenuSafePublisher.shared.service }
  @Binding var customizing: TerminalSessionSummary?
  @Binding var savingAsScout: TerminalSessionSummary?
  @Binding var deleting: WorkLeadDeletePlan?
  @Binding var errorMessage: String?
  let onChanged: @MainActor (_ sessionId: String) async -> Void
  let onDelete: @MainActor (WorkLeadDeletePlan, _ keepsThreads: Bool) async -> Void
  let onMadeScout: () -> Void
  @State private var deletingLead = false

  private func runDelete(_ plan: WorkLeadDeletePlan, keepsThreads: Bool) {
    guard !deletingLead else { return }
    deletingLead = true
    UIAccessibility.post(notification: .announcement, argument: "Deleting Lead")
    Task { @MainActor in
      await onDelete(plan, keepsThreads)
      deletingLead = false
    }
  }

  func body(content: Content) -> some View {
    content
      .accessibilityHidden(deletingLead)
      .overlay {
        if deletingLead {
          ZStack {
            Color.black.opacity(0.18)
              .ignoresSafeArea()
            HStack(spacing: 10) {
              ProgressView()
                .tint(ADEColor.accent)
              Text("Deleting…")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .workChatGlass(in: Capsule(style: .continuous))
          }
          .transition(.opacity)
          .accessibilityElement(children: .combine)
          .accessibilityLabel("Deleting Lead")
        }
      }
      .animation(.default, value: deletingLead)
      .sheet(item: $customizing) { lead in
        WorkLeadCustomizeSheet(session: lead) {
          await onChanged(lead.id)
        }
      }
      .sheet(item: $savingAsScout) { lead in
        MakeScoutFromChatSheet(
          store: BotsStore.shared,
          sessionId: lead.id,
          chatTitle: lead.title,
          machineKey: syncService.remoteChatMachineKey(sessionId: lead.id),
          machineName: syncService.chatMachineName(sessionId: lead.id) ?? "this computer",
          onMade: { _ in onMadeScout() }
        )
      }
      .alert(
        "Delete this Lead?",
        isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
        presenting: deleting
      ) { plan in
        if !plan.leadComputerGone {
          Button("Delete Lead, keep threads", role: .destructive) { runDelete(plan, keepsThreads: true) }
        }
        Button("Delete Lead & threads", role: .destructive) { runDelete(plan, keepsThreads: false) }
        Button("Cancel", role: .cancel) {}
      } message: { plan in
        Text(plan.message)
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
    "\(offer.threadCount) \(offer.threadCount == 1 ? "thread" : "threads")"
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
            Text("Built for longer tasks spanning multiple agents and threads.")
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
