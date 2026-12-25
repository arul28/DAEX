import SwiftUI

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
    let threads = workLeadThreads(leadId: lead.id, sessions: sessions, chatSummaries: chatSummaries)
    let count = max(threads.count, listedCount)
    guard count > 0 else { return nil }
    let cloudKeys = threads.compactMap { thread -> String? in
      let key = workParseRemoteLaneId(thread.laneId)?.machineKey
        ?? remoteChatMachineKey(sessionId: thread.id)
        ?? focusedMachineKey
      return isCloudFleetKey(key) ? key : nil
    }
    let borrowedByLead = cloudBorrowedInstances(deletingChats: [lead.id], keepsSubagents: true)
    let ownIds = Set(borrowedByLead.map(\.id))
    let borrowedByAll = cloudBorrowedInstances(deletingChats: Set(threads.map(\.id) + [lead.id]))
    return WorkLeadDeletePlan(
      lead: lead,
      threads: threads,
      threadCount: count,
      cloudCount: Set(cloudKeys).count,
      leadComputerGone: cloudSessionRest(lead.id) == .deleted,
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
    for thread in plan.threads {
      let isChat = isChatSession(thread)
      do {
        if keepsThreads {
          // CLI threads don't take `updateChatSession`; `keepSubagents: true`
          // on `chat.delete` keeps them from cascading with the Lead. A deleted
          // computer's saved copy has no live host to update.
          guard isChat, cloudSessionRest(thread.id) != .deleted else { continue }
          if cloudSessionRest(thread.id) == .asleep {
            try await wakeCloudComputerForChat(sessionId: thread.id)
          }
          _ = try await updateChatSession(sessionId: thread.id, spawnKind: AgentChatSpawnKind.peer.wireValue)
        } else if isChat {
          try await deleteChatSession(sessionId: thread.id, permanent: true)
        } else {
          try await deleteWorkSession(sessionId: thread.id, permanent: true)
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
    try await deleteChatSession(sessionId: plan.lead.id, permanent: true, keepSubagents: keepsThreads)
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
  /// The DAEX Cloud computers it borrowed itself: they go either way.
  var borrowedByLead: [CloudServerInstance] = []
  /// Those its threads borrowed: they go only with the threads.
  var borrowedByThreads: [CloudServerInstance] = []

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
    guard let borrowed = cloudBorrowedLeadDeleteSentence(lead: borrowedByLead, threads: borrowedByThreads) else {
      return line + ". Lanes and computers stay either way."
    }
    return "\(borrowed) \(line). Lanes and their own computers stay either way."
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
  let onChanged: @MainActor () async -> Void
  let onDelete: (WorkLeadDeletePlan, _ keepsThreads: Bool) -> Void
  let onMadeScout: () -> Void

  func body(content: Content) -> some View {
    content
      .sheet(item: $customizing) { lead in
        WorkLeadCustomizeSheet(session: lead, onChanged: onChanged)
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
          Button("Delete Lead, keep threads") { onDelete(plan, true) }
        }
        Button("Delete Lead & threads", role: .destructive) { onDelete(plan, false) }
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

/// Offers a chat that already runs several threads to become a Lead. Mirrors
/// desktop `LeadPromotionCard`; Dismiss is kept per chat on this phone.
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

  var body: some View {
    if !dismissed {
      HStack(alignment: .top, spacing: 10) {
        LeadAvatarView(lead: nil, seed: leadAvatarSeed(title: offer.title, sessionId: sessionId), size: 32, animated: false)
        VStack(alignment: .leading, spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Turn into a Lead?")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Text("Let this chat run your \(offer.threadCount) threads. They move under it, and you get one answer.")
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          HStack(spacing: 8) {
            Button {
              ADEHaptics.light()
              promoting = true
              Task {
                await onMakeLead()
                promoting = false
              }
            } label: {
              buttonLabel(promoting ? "Making Lead…" : "Make Lead")
            }
            .buttonStyle(.borderedProminent)
            .disabled(!enabled || promoting)
            Button {
              withAnimation(.snappy) { dismissed = true }
            } label: {
              buttonLabel("Dismiss")
            }
            .buttonStyle(.bordered)
            .disabled(promoting)
          }
        }
        Spacer(minLength: 0)
      }
      .padding(10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("Work.Chat.LeadPromotionCard")
    }
  }

  private func buttonLabel(_ text: String) -> some View {
    Text(text)
      .font(.caption.weight(.semibold))
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
  }
}
